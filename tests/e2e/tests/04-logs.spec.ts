import { test, expect } from "@playwright/test";
import { pullNginx, createContainer, startContainer, removeContainer } from "./helpers";

// P4 — the Logs tab fetches and renders a container's logs.

test.describe("container logs viewer", () => {
  test.beforeAll(async ({ request }) => {
    await pullNginx(request);
  });

  test("Logs tab shows the container's log output", async ({ page, request }) => {
    const name = "e2e-logs";
    await removeContainer(request, name);
    await createContainer(request, name);
    await startContainer(request, name); // nginx writes startup logs

    try {
      await page.goto("/");
      await page.locator("#nav-containers-btn").click();
      const card = page.locator("#containers-list .card").filter({ hasText: name }).first();
      await expect(card).toBeVisible();

      // The Logs tab link triggers logs(); the output lands in the card's <pre>.
      await card.getByRole("button", {name:"Logs", exact:true}).click();
      const pre = card.locator(".pane pre");
      // timestamps=true is requested, so each line is prefixed with an RFC3339 stamp.
      await expect(pre).toContainText(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      const logView = card.locator('.log-view');
      await logView.getByRole('button', { name: 'Fullscreen logs' }).click();
      await expect.poll(() => page.evaluate(() => document.fullscreenElement?.className)).toBe('log-view');
      await expect(logView.getByRole('button', { name: 'Exit fullscreen logs' }).locator('svg')).toBeVisible();
      await logView.getByRole('button', { name: 'Close logs' }).click();
      await expect(logView).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();

      await card.getByRole('button', { name: 'Terminal', exact: true }).click();
      const terminalView = card.locator('.terminal-view');
      await terminalView.getByRole('button', { name: 'Fullscreen terminal' }).click();
      await expect.poll(() => page.evaluate(() => document.fullscreenElement?.className)).toBe('terminal-view');
      await expect(terminalView.getByRole('button', { name: 'Close terminal' }).locator('svg')).toBeVisible();
      await terminalView.getByRole('button', { name: 'Close terminal' }).click();
      await expect(terminalView).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
    } finally {
      await removeContainer(request, name);
    }
  });
});
