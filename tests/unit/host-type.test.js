import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectHostInfo } from '../../src/host-type.js';

test('host type detection handles virtual, physical, and unavailable indicators', async () => {
  const probe = (vendor, product, cpu = '', dockerHost = '') => detectHostInfo({ dockerHost, read: async path => path.endsWith('sys_vendor') ? vendor : path.endsWith('product_name') ? product : cpu });
  assert.equal((await probe('VMware, Inc.', 'VMware Virtual Platform')).hostType, 'virtual');
  assert.equal((await probe('HP', 'ProLiant', 'flags : hypervisor')).hostType, 'virtual');
  assert.deepEqual(await probe(' HP\n', ' ProLiant\n'), { hostType: 'physical', hostVendor: 'HP', productName: 'ProLiant' });
  assert.equal((await probe('Unknown', 'Unknown')).hostType, 'unknown');
  assert.deepEqual(await probe('HP', 'ProLiant', '', 'tcp://remote:2375'), { hostType: 'unknown', hostVendor: null, productName: null });
  assert.deepEqual(await detectHostInfo({ dockerHost: '', read: async () => { throw Error('unavailable'); } }), { hostType: 'unknown', hostVendor: null, productName: null });
});
