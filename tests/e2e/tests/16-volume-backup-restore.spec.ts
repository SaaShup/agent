import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('**/info', route => route.fulfill({ json: { version: 'test', docker: { Version: 'test' }, dockerInfo: {}, config: {} } }));
  await page.route('**/system/usage', route => route.fulfill({ json: { images: { size: 0 }, containers: { size_rootfs: 0 }, volumes: 0, build_cache: 0 } }));
  for (const resource of ['containers', 'images', 'networks', 'registries']) await page.route(`**/api/${resource}`, route => route.fulfill({ json: [] }));
});

test('backup URL is offered and prefilled when restoring to another volume', async ({ page }) => {
  const url = 'http://source.example/api/volumes/backups/example/download';
  const calls: { path: string, body: any }[] = [];
  await page.route('**/api/volumes', route => route.fulfill({ json: { Volumes: [{ Name: 'source-volume', Driver: 'local' }, { Name: 'destination-volume', Driver: 'local' }], Warnings: null } }));
  await page.route('**/api/engine/volumes/backup', route => { calls.push({ path: 'backup', body: route.request().postDataJSON() }); return route.fulfill({ json: { url } }); });
  await page.route('**/api/engine/volumes/restore', route => { calls.push({ path: 'restore', body: route.request().postDataJSON() }); return route.fulfill({ json: { name: 'destination-volume', restored: true } }); });
  await page.goto('/#volumes');
  const source = page.locator('#volumes-list .card').filter({ hasText: 'source-volume' });
  const destination = page.locator('#volumes-list .card').filter({ hasText: 'destination-volume' });
  await expect(source).toBeVisible();
  page.on('dialog', dialog => { if (dialog.type() === 'prompt') expect(dialog.defaultValue()).toBe(url); return dialog.accept(); });
  await source.getByRole('button', { name: 'Backup' }).click();
  await expect.poll(() => calls.length).toBe(1);
  await destination.getByRole('button', { name: 'Restore' }).click();
  await expect(page.locator('#volume-restore-name')).toHaveValue('destination-volume');
  await expect(page.locator('#volume-restore-url')).toHaveValue(url);
  await page.locator('#volume-restore-username').fill('agent');
  await page.locator('#volume-restore-password').fill('secret');
  await page.locator('#volume-restore-form').getByRole('button', { name: 'Restore' }).click();
  await expect(page.locator('#volume-restore-dialog')).toBeHidden();
  expect(calls).toEqual([
    { path: 'backup', body: { data: { name: 'source-volume' } } },
    { path: 'restore', body: { data: { name: 'destination-volume', source_url: url, source_username: 'agent', source_password: 'secret' } } },
  ]);
});

test('restore errors remain visible and preserve the entered values', async ({ page }) => {
  await page.route('**/api/volumes', route => route.fulfill({ json: { Volumes: [{ Name: 'destination-volume', Driver: 'local' }], Warnings: null } }));
  await page.route('**/api/engine/volumes/restore', route => route.fulfill({ status: 409, json: { message: 'Destination volume is not empty' } }));
  await page.goto('/#volumes');
  await page.locator('#volumes-list .card').getByRole('button', { name: 'Restore' }).click();
  await page.locator('#volume-restore-url').fill('http://source.example/backup');
  await page.locator('#volume-restore-form').getByRole('button', { name: 'Restore' }).click();
  await expect(page.locator('#volume-restore-error')).toHaveText('Destination volume is not empty');
  await expect(page.locator('#volume-restore-url')).toHaveValue('http://source.example/backup');
  await expect(page.locator('#volume-restore-dialog')).toBeVisible();
});
