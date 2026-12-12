import { readFile } from 'node:fs/promises';

// Host DMI data is often visible through the container's read-only sysfs mount.
export async function detectHostInfo({ dockerHost = process.env.DOCKER_HOST, read = readFile } = {}) {
  if (dockerHost && dockerHost !== 'unix:///var/run/docker.sock' && dockerHost !== 'unix://') return { hostType: 'unknown', hostVendor: null, productName: null };
  const load = path => read(path, 'utf8').catch(() => '');
  const [vendor, product, cpu] = await Promise.all([
    load('/sys/class/dmi/id/sys_vendor'), load('/sys/class/dmi/id/product_name'), load('/proc/cpuinfo')
  ]);
  const identity = `${vendor} ${product}`;
  let hostType = 'unknown';
  if (/\b(kvm|qemu|vmware|virtualbox|virtual machine|hyper-v|xen|bhyve|bochs|parallels|openstack|hvm domu|amazon ec2|google compute engine)\b/i.test(identity) || /^flags\s*:.*\bhypervisor\b/im.test(cpu)) hostType = 'virtual';
  else if (/^(dell inc\.|dell|hewlett-packard|hp|hpe|lenovo|asustek computer inc\.|acer|supermicro|super micro computer, inc\.|framework)\s*$/i.test(vendor.trim()) && product.trim() && !/^(unknown|none|to be filled by o\.e\.m\.|default string|system product name)$/i.test(product.trim())) hostType = 'physical';
  return { hostType, hostVendor: vendor.trim() || null, productName: product.trim() || null };
}
