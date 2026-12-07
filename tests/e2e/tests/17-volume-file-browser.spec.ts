import { readFileSync } from 'node:fs';
import { test, expect, Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('**/info', route => route.fulfill({ json: { version: 'test', docker: { Version: 'test' }, dockerInfo: {}, config: {} } }));
  await page.route('**/system/usage', route => route.fulfill({ json: { images: { size: 0 }, containers: { size_rootfs: 0 }, volumes: 0, build_cache: 0 } }));
  for (const resource of ['containers', 'images', 'networks', 'registries']) await page.route(`**/api/${resource}`, route => route.fulfill({ json: [] }));
  await page.route('**/api/volumes', route => route.fulfill({ json: { Volumes: [{ Name: 'my-volume', Driver: 'local' }], Warnings: null } }));
});

function routeBrowse(page: Page) {
  return page.route('**/api/volumes/*/browse*', route => {
    const path = new URL(route.request().url()).searchParams.get('path') || '';
    if (path === '') {
      return route.fulfill({ json: { type: 'directory', entries: [
        { name: 'notes.txt', type: 'file', size: 27 },
        { name: 'sub', type: 'directory' },
        { name: 'photo.png', type: 'file', size: 2000000 },
      ], truncated: false } });
    }
    if (path === 'notes.txt') return route.fulfill({ json: { type: 'file', content: 'Hello from the mocked file' } });
    if (path === 'photo.png') return route.fulfill({ status: 400, json: { message: 'Binary files cannot be previewed' } });
    return route.fulfill({ status: 404, json: { message: 'File or directory not found' } });
  });
}

function routeFile(page: Page, body: string, filename: string, calls: string[]) {
  return page.route('**/api/volumes/*/file*', route => {
    calls.push(new URL(route.request().url()).searchParams.get('path') || '');
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/plain', 'content-disposition': `attachment; filename="${filename}"` }, body });
  });
}

test('browsing a volume lists files and folders, each file offering its own download button', async ({ page }) => {
  await routeBrowse(page);
  await page.goto('/#volumes');
  await page.locator('#volumes-list .card').getByRole('button', { name: 'Browse files' }).click();
  await expect(page.locator('#volume-browser-dialog')).toBeVisible();
  const list = page.locator('#volume-browser-list');
  await expect(list.getByRole('button', { name: /notes\.txt/ })).toBeVisible();
  await expect(list.getByRole('button', { name: /^📁 sub/ })).toBeVisible();
  await expect(list.getByRole('button', { name: /photo\.png/ })).toBeVisible();
  // Only the two files get a companion Download button, not the folder.
  await expect(list.getByRole('button', { name: 'Download' })).toHaveCount(2);
});

test('downloading a file directly from the listing does not require opening it first', async ({ page }) => {
  const fileRequests: string[] = [];
  await routeBrowse(page);
  await routeFile(page, 'Hello from the mocked file', 'notes.txt', fileRequests);
  await page.goto('/#volumes');
  await page.locator('#volumes-list .card').getByRole('button', { name: 'Browse files' }).click();
  const row = page.locator('#volume-browser-list .volume-browser-row').filter({ hasText: 'notes.txt' });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    row.getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('notes.txt');
  expect(readFileSync(await download.path(), 'utf8')).toBe('Hello from the mocked file');
  expect(fileRequests).toEqual(['notes.txt']);
});

test('previewing a text file also offers a download button for the same content', async ({ page }) => {
  const fileRequests: string[] = [];
  await routeBrowse(page);
  await routeFile(page, 'Hello from the mocked file', 'notes.txt', fileRequests);
  await page.goto('/#volumes');
  await page.locator('#volumes-list .card').getByRole('button', { name: 'Browse files' }).click();
  await page.locator('#volume-browser-list').getByRole('button', { name: /notes\.txt/ }).click();
  await expect(page.locator('#volume-browser-content')).toHaveText('Hello from the mocked file');
  const downloadButton = page.locator('#volume-browser-download-current');
  await expect(downloadButton).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
  expect(download.suggestedFilename()).toBe('notes.txt');
  expect(fileRequests).toEqual(['notes.txt']);
});

test('a file that cannot be previewed offers a download button instead', async ({ page }) => {
  const fileRequests: string[] = [];
  await routeBrowse(page);
  await routeFile(page, '\x89PNG-fake-bytes', 'photo.png', fileRequests);
  await page.goto('/#volumes');
  await page.locator('#volumes-list .card').getByRole('button', { name: 'Browse files' }).click();
  await page.locator('#volume-browser-list').getByRole('button', { name: /photo\.png/ }).click();
  await expect(page.locator('.volume-browser-error')).toHaveText('Binary files cannot be previewed');
  await expect(page.locator('#volume-browser-content')).toBeHidden();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#volume-browser-list').getByRole('button', { name: 'Download instead' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('photo.png');
  expect(fileRequests).toEqual(['photo.png']);
});

test('navigating into a subfolder resets the preview and download state', async ({ page }) => {
  const requestedPaths: string[] = [];
  await page.route('**/api/volumes/*/browse*', route => {
    const path = new URL(route.request().url()).searchParams.get('path') || '';
    requestedPaths.push(path);
    if (path === '') return route.fulfill({ json: { type: 'directory', entries: [{ name: 'notes.txt', type: 'file', size: 27 }, { name: 'sub', type: 'directory' }], truncated: false } });
    if (path === 'notes.txt') return route.fulfill({ json: { type: 'file', content: 'Hello from the mocked file' } });
    if (path === 'sub') return route.fulfill({ json: { type: 'directory', entries: [], truncated: false } });
    return route.fulfill({ status: 404, json: { message: 'File or directory not found' } });
  });
  await page.goto('/#volumes');
  await page.locator('#volumes-list .card').getByRole('button', { name: 'Browse files' }).click();
  await page.locator('#volume-browser-list').getByRole('button', { name: /notes\.txt/ }).click();
  await expect(page.locator('#volume-browser-download-current')).toBeVisible();
  // Opening a file replaces the list with just a parent-folder link: go back before opening a sibling.
  await page.locator('#volume-browser-list').getByRole('button', { name: '← Parent folder' }).click();
  await page.locator('#volume-browser-list').getByRole('button', { name: /^📁 sub/ }).click();
  await expect(page.locator('#volume-browser-content')).toBeHidden();
  await expect(page.locator('#volume-browser-download-current')).toBeHidden();
  await expect(page.locator('#volume-browser-list')).toContainText('This folder is empty.');
  expect(requestedPaths).toEqual(['', 'notes.txt', '', 'sub']);
});
