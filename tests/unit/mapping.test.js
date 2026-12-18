import { test } from 'node:test';
import assert from 'node:assert/strict';
import { containerRecord, createOptions, imageRecord, networkSubnet, resourceLimits } from '../../src/mapping.js';
import { usage, demux } from '../../src/docker.js';
import { metrics } from '../../src/metrics.js';
const c = { Id:'abc',Name:'/demo',Image:'sha256:image',Config:{Hostname:'host',Env:['A=x=y','EMPTY='],Labels:{'a"':'<script>'},Cmd:['sh']},State:{Status:'exited',ExitCode:3},HostConfig:{CapAdd:['CAP_NET_ADMIN'],RestartPolicy:{Name:''},PortBindings:{'80/tcp':[{HostPort:'8080'}]},LogConfig:{Type:'local',Config:{'max-size':'10m'}},Devices:[{PathInContainer:'/dev/a',PathOnHost:'/dev/b'}],Sysctls:{'net.ipv4.ip_forward':'1'}},NetworkSettings:{Networks:{bridge:{}}},Mounts:[{Type:'volume',Name:'data',Destination:'/data',RW:false},{Type:'bind',Source:'/host',Destination:'/mount',RW:true}] };
test('optional resource limits support unlimited defaults, independent limits and inventory round trips', () => {
 assert.deepEqual(resourceLimits(), {});
 assert.deepEqual(resourceLimits(null), {});
 for (const full of [false, true]) {
  const options = d => createOptions({ name: 'demo', image: { name: 'alpine' }, ...d }, full).HostConfig;
  assert.equal(Object.hasOwn(options({}), 'Memory'), false);
  assert.equal(Object.hasOwn(options({}), 'NanoCpus'), false);
  assert.equal(options({ memory_limit: 0, cpu_limit: 0 }).Memory, 0);
  assert.equal(options({ memory_limit: 0, cpu_limit: 0 }).NanoCpus, 0);
  assert.equal(options({ memory_limit: 6291456 }).Memory, 6291456);
  assert.equal(Object.hasOwn(options({ memory_limit: 6291456 }), 'NanoCpus'), false);
  assert.equal(options({ cpu_limit: 0.5 }).NanoCpus, 500000000);
  assert.equal(Object.hasOwn(options({ cpu_limit: 0.5 }), 'Memory'), false);
  const record = containerRecord({ HostConfig: { Memory: 536870912, NanoCpus: 1500000000 } }, 1);
  assert.equal(record.memory_limit, 536870912);
  assert.equal(record.cpu_limit, 1.5);
  assert.equal(options(record).Memory, 536870912);
  assert.equal(options(record).NanoCpus, 1500000000);
 }
 const unlimited = containerRecord({}, 1);
 assert.equal(unlimited.memory_limit, 0);
 assert.equal(unlimited.cpu_limit, 0);
 assert.equal(resourceLimits({ cpu_limit: 0.07 }).NanoCpus, 70000000);
});
test('invalid limits reject nonnumeric, negative, undersized and unsafe values', () => {
 for (const memory_limit of [-1, 1, 6291455, 6291456.5, '536870912', null, true, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
  assert.throws(() => resourceLimits({ memory_limit }), { statusCode: 400, message: /memory_limit/ });
 }
 for (const cpu_limit of [-1, '1', null, true, {}, NaN, Infinity, 1e10, 1e-12]) {
  assert.throws(() => resourceLimits({ cpu_limit }), { statusCode: 400, message: /cpu_limit/ });
 }
});
test('network subnet accepts valid IPv4/IPv6 CIDR ranges, is optional, and rejects malformed or out-of-range input', () => {
 assert.equal(networkSubnet(undefined), undefined);
 assert.equal(networkSubnet('172.30.0.0/16'), '172.30.0.0/16');
 assert.equal(networkSubnet(' 172.30.0.0/16 '), '172.30.0.0/16');
 assert.equal(networkSubnet('10.0.0.0/8'), '10.0.0.0/8');
 assert.equal(networkSubnet('8.8.8.0/24'), '8.8.8.0/24');
 assert.equal(networkSubnet('2001:db8::/32'), '2001:db8::/32');
 assert.equal(networkSubnet('fd00::/64'), 'fd00::/64');
 for (const subnet of [123, null, {}, [], '172.30.0.0', '172.30.0.0/33', '172.30.0.0/-1', 'not-an-ip/16', 'fd00::/129', '172.30.0.0/16/8', '']) {
  assert.throws(() => networkSubnet(subnet), { statusCode: 400, message: /subnet/ });
 }
});
test('inspection mapping preserves nested plugin fields and values',()=>{
 const r=containerRecord(c,5,7);assert.equal(r.id,7);assert.equal(r.host,5);assert.equal(r.name,'demo');assert.equal(r.env[0].value,'x=y');assert.equal(r.env[1].value,'');assert.deepEqual(r.cap_add,['NET_ADMIN']);assert.equal(r.restart_policy,'no');assert.deepEqual(r.ports,[{public_port:'8080',private_port:'80',type:'tcp'}]);assert.equal(r.mounts[0].read_only,true);assert.equal(r.binds[0].read_only,false);assert.equal(r.devices[0].host_path,'/dev/b');assert.equal(r.log_driver_options[0].option_name,'max-size');assert.deepEqual(r.sysctls,[{key:'net.ipv4.ip_forward',value:'1'}]);assert.equal(r.image.ImageID,'sha256:image');assert.equal(r.exitCode,3);
});
test('recreation maps complete writable configuration without shell interpolation',()=>{
 const d={...containerRecord(c,5),image:{ImageID:'sha256:image'},hostname:"host'$(touch /tmp/injected)",ports:[{private_port:80,public_port:8080,type:'tcp'},{private_port:81,public_port:-1,type:'udp'}],network_settings:[{network:{name:'host',driver:'host'}}],secOpt:['no-new-privileges'],pid_mode:'host',extra_hosts:['x:1.2.3.4']};
 const o=createOptions(d,true);assert.equal(o.Hostname,d.hostname);assert.equal(o.Image,'sha256:image');assert.deepEqual(o.Env,['A=x=y','EMPTY=']);assert.equal(o.HostConfig.NetworkMode,'host');assert.equal(o.HostConfig.Mounts.length,2);assert.equal(o.HostConfig.Mounts[0].ReadOnly,true);assert.equal(o.HostConfig.Devices[0].CgroupPermissions,'rwm');assert.deepEqual(o.ExposedPorts,{'80/tcp':{}});assert.deepEqual(o.HostConfig.PortBindings['80/tcp'],[{HostIp:'',HostPort:'8080'}]);assert.deepEqual(o.HostConfig.SecurityOpt,d.secOpt);assert.deepEqual(o.HostConfig.Sysctls,{'net.ipv4.ip_forward':'1'});
});
test('healthcheck reporting converts Docker\'s nanosecond config to seconds, applies defaults, and surfaces null when disabled',()=>{
 const withHealth=containerRecord({...c,Config:{...c.Config,Healthcheck:{Test:['CMD-SHELL','curl -f http://localhost'],Interval:10e9,Timeout:5e9,Retries:5,StartPeriod:20e9}},State:{Status:'running',Running:true,StartedAt:new Date().toISOString(),Health:{Status:'healthy'}}},5,7);
 assert.deepEqual(withHealth.healthcheck,{test:['CMD-SHELL','curl -f http://localhost'],interval:10,timeout:5,retries:5,start_period:20});
 assert.equal(withHealth.health_status,'healthy');
 const defaults=containerRecord({...c,Config:{...c.Config,Healthcheck:{Test:['CMD','true']}}},5,7);
 assert.deepEqual(defaults.healthcheck,{test:['CMD','true'],interval:30,timeout:30,retries:3,start_period:0});
 const disabled=containerRecord({...c,Config:{...c.Config,Healthcheck:{Test:['NONE']}}},5,7);
 assert.equal(disabled.healthcheck,null);
 const emptyTest=containerRecord({...c,Config:{...c.Config,Healthcheck:{Test:[]}}},5,7);
 assert.equal(emptyTest.healthcheck,null);
 const noTest=containerRecord({...c,Config:{...c.Config,Healthcheck:{}}},5,7);
 assert.equal(noTest.healthcheck,null);
 const none=containerRecord(c,5,7);
 assert.equal(none.healthcheck,null);
 assert.equal(none.health_status,'none');
});
test('health status is hidden once the container stops, even when Docker kept the last health value, and absent when nothing is configured',()=>{
 const stopped=containerRecord({...c,State:{Status:'exited',Running:false,Health:{Status:'unhealthy'}}},5,7);
 assert.equal(stopped.health_status,'none');
 const runningNoHealth=containerRecord({...c,State:{Status:'running',Running:true,StartedAt:new Date().toISOString()}},5,7);
 assert.equal(runningNoHealth.health_status,'none');
});
test('healthcheck create options translate seconds into Docker\'s nanosecond HealthConfig and omit when absent',()=>{
 const o=createOptions({name:'demo',image:{name:'alpine'},healthcheck:{test:['CMD-SHELL','curl -f http://localhost'],interval:15,timeout:3,retries:2,start_period:5}},true);
 assert.deepEqual(o.Healthcheck,{Test:['CMD-SHELL','curl -f http://localhost'],Interval:15e9,Timeout:3e9,Retries:2,StartPeriod:5e9});
 const bare=createOptions({name:'demo',image:{name:'alpine'},healthcheck:{test:['CMD','true']}},true);
 assert.deepEqual(bare.Healthcheck,{Test:['CMD','true'],Interval:30e9,Timeout:30e9,Retries:3,StartPeriod:0});
 assert.equal(createOptions({name:'demo',image:{name:'alpine'}},true).Healthcheck,undefined);
 assert.equal(createOptions({name:'demo',image:{name:'alpine'},healthcheck:{test:[]}},true).Healthcheck,undefined);
});
test('image mapping handles registry ports, digests and untagged images',()=>{
 const r=imageRecord({RepoTags:['localhost:5000/ns/app:v1'],RepoDigests:['localhost:5000/ns/app@sha256:abc'],Id:'sha256:x',Size:1048576},1,[{id:9,images:['localhost:5000/ns/app:v1']}]);assert.equal(r.name,'localhost:5000/ns/app');assert.equal(r.version,'v1');assert.equal(r.Digest,'sha256:abc');assert.equal(r.registry.id,9);assert.equal(r.size,1);
 assert.equal(imageRecord({Id:'sha256:x',Size:1},1).version,'<none>');
 assert.equal(imageRecord({RepoDigests:['repo@sha256:abc'],Id:'sha256:x',Size:1},1).version,'sha256:abc');
});
test('disk usage aggregates null arrays and all size fields',()=>{assert.deepEqual(usage({Images:[{Size:5,SharedSize:2,VirtualSize:7}],Containers:[{SizeRootFs:3}],Volumes:[{UsageData:{Size:4}}],BuildCache:[{Size:8}],LayersSize:9}),{layers_size:9,images:{size:5,shared_size:2,virtual_size:7},containers:{size_rootfs:3},volumes:4,build_cache:8});assert.equal(usage({}).images.size,0);});
test('Docker stream demultiplexing preserves plain TTY and decodes every frame',()=>{const data=Buffer.from('hello');const h=Buffer.alloc(8);h[0]=1;h.writeUInt32BE(data.length,4);assert.equal(demux(Buffer.concat([h,data,h,data])).toString(),'hellohello');assert.equal(demux(data).toString(),'hello');});
test('Prometheus escapes labels and exposes all seven metric families on daemon failure',async()=>{const a={docker:{listContainers:async()=>[{State:'running',Names:['/a"\\\nb'],Status:'Up'}]},volumeManager:{list:async()=>({Volumes:[]})},netbox:{errors:4}};const result=await metrics(a);assert.match(result,/name="\/a\\"\\\\\\nb"/);assert.equal((result.match(/# TYPE /g)||[]).length,7);a.docker.listContainers=async()=>{throw Error('offline')};assert.match(await metrics(a),/socket="\/var\/run\/docker.socket"} 0/);});
test('Prometheus volume metrics report usage from either source, skip invalid values, and tolerate a volume manager failure',async()=>{
 const a={docker:{listContainers:async()=>[]},volumeManager:{list:async()=>({Volumes:[
  {Name:'quota-managed',usage_bytes:1024,max_size:10},
  {Name:'plain',UsageData:{Size:2048}},
  {Name:'unknown-usage'},
  {Name:'negative',usage_bytes:-1},
 ]})},netbox:{errors:0}};
 const result=await metrics(a);
 assert.match(result,/agent_volume_usage_bytes{name="quota-managed"} 1024/);
 assert.match(result,/agent_volume_limit_bytes{name="quota-managed"} 10485760/);
 assert.match(result,/agent_volume_usage_bytes{name="plain"} 2048/);
 assert.ok(!result.includes('name="unknown-usage"'));
 assert.ok(!result.includes('name="negative"'));
 assert.ok(!result.includes('agent_volume_limit_bytes{name="plain"'));
 a.volumeManager.list=async()=>({});
 assert.ok(!(await metrics(a)).includes('agent_volume_usage_bytes{name='));
 a.volumeManager.list=async()=>{throw Error('docker unreachable')};
 const degraded=await metrics(a);
 assert.ok(!degraded.includes('agent_volume_usage_bytes{name='));
 assert.match(degraded,/# HELP agent_volume_usage_bytes/);
});


test('Prometheus status labels remain identical as containers age and retain health changes',async()=>{
 const container={State:'running',Names:['/stable'],Status:''};
 const agent={docker:{listContainers:async()=>[container]},netbox:{errors:0}};
 for(const health of ['', ' (healthy)', ' (unhealthy)', ' (health: starting)']) {
  container.Status='Up 2 seconds'+health;const first=await metrics(agent);
  container.Status='Up 3 days'+health;const later=await metrics(agent);
  assert.equal(later,first);assert.ok(later.includes(`status="running${health}"`));assert.ok(!later.includes('Up '));
 }
 container.Status='Up 5 minutes (unhealthy)';const unhealthy=await metrics(agent);
 container.Status='Up 5 minutes (healthy)';assert.notEqual(await metrics(agent),unhealthy);
});

test('supplementary groups round trip and support multiple numeric IDs and names', () => {
 const record = containerRecord({ HostConfig: { GroupAdd: ['989', 'video'] } }, 1);
 assert.deepEqual(record.group_add, ['989', 'video']);
 for (const full of [false, true]) {
  assert.deepEqual(createOptions({ name: 'demo', image: { name: 'alpine' }, group_add: record.group_add }, full).HostConfig.GroupAdd, ['989', 'video']);
  assert.deepEqual(createOptions({ name: 'demo', image: { name: 'alpine' }, group_add: [] }, full).HostConfig.GroupAdd, []);
  assert.equal(createOptions({ name: 'demo', image: { name: 'alpine' } }, full).HostConfig.GroupAdd, undefined);
 }
 assert.deepEqual(containerRecord({}, 1).group_add, []);
 for (const group_add of [null, '989', [989], [''], ['   '], ['a\0b']]) {
  assert.throws(() => createOptions({ image: { name: 'alpine' }, group_add }), { statusCode: 400, message: /group_add/ });
 }
});
