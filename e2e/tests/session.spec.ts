import { expect, test, type Route } from '@playwright/test';
import { password } from '../env';

// These log in and out themselves, so they start without the shared session.
test.use({ storageState: { cookies: [], origins: [] } });

test('the login screen refuses a wrong password and opens the page on the right one', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#login')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();

  await page.locator('#login-password').fill('not-the-password');
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page.locator('#login-error')).toHaveText('Неверный пароль');

  await page.locator('#login-password').fill(password);
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#q')).toBeFocused();
});

// Only the server can clear the cookie, so without its answer the browser is
// still logged in, and a login screen would hide that.
for (const [failure, fail] of [
  ['no answer', (route: Route) => route.abort()],
  ['a proxy error', (route: Route) => route.fulfill({ status: 502, body: 'bad gateway' })],
] as const) {
  test(`a logout that fails says so and can be repeated: ${failure}`, async ({ page }) => {
    expect((await page.request.post('/api/login', { data: { password } })).ok()).toBe(true);
    await page.goto('/');
    await page.getByRole('button', { name: 'Настройки' }).click();

    await page.route('**/api/logout', fail);
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(page.locator('#set-status')).toContainText('Выйти не удалось');
    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#login')).toBeHidden();

    await page.unroute('**/api/logout');
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(page.locator('#login')).toBeVisible();
    expect((await page.request.get('/api/settings')).status()).toBe(401);
  });
}

// The server clears the cookie even when it can't delete the session.
test('a logout the server answers with a 500 still closes the page', async ({ page }) => {
  expect((await page.request.post('/api/login', { data: { password } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: 'Настройки' }).click();

  await page.route('**/api/logout', (route) => route.fulfill({ status: 500, json: { error: 'internal error' } }));
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.locator('#login')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
});

test('logging out forgets the kept page', async ({ page }) => {
  const kept = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('startpage.last.')));

  expect((await page.request.post('/api/login', { data: { password } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.locator('#app')).toBeVisible();
  await expect.poll(kept).toContain('startpage.last.settings');

  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.locator('#login')).toBeVisible();
  expect(await kept()).toEqual([]);

  // Nothing private flashes on the next open either.
  await page.reload();
  await expect(page.locator('#login')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
});
