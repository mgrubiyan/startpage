import { expect, test, type Request } from '@playwright/test';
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

// What was asked before logging out may be answered after it. That answer
// belongs to nobody: it mustn't be kept, nor bring the page back.
const late = {
  settings: { json: { searchEngine: 'g', city: 'Москва', crypto: [], shares: [], calendars: 0 } },
  tasks: { json: [{ id: 1, title: 'Личное', done: false }] },
  art: { json: { title: 'Картина', artist: '', date: '', url: '', image: '/api/art/image?v=late' } },
  'art/image?v=late': {
    contentType: 'image/gif',
    body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
  },
};

for (const held of Object.keys(late) as (keyof typeof late)[]) {
  test(`an answer that arrives after logging out is dropped: ${held}`, async ({ page }) => {
    let release: () => void = () => {};
    const loggedOut = new Promise<void>((resolve) => { release = resolve; });
    // Fulfilled rather than continued: by then the server would answer 401, not
    // the 200 that was already on its way.
    for (const name of [held, 'art', 'art/image?v=late'] as const) {
      await page.route((url) => url.pathname + url.search === `/api/${name}`, async (route) => {
        if (name === held) await loggedOut;
        await route.fulfill(late[name]);
      });
    }

    expect((await page.request.post('/api/login', { data: { password } })).ok()).toBe(true);
    const asked = page.waitForRequest((r) => r.url().endsWith(`/api/${held}`));
    await page.goto('/');
    await asked;
    // Not a real click: with the settings held back the button isn't shown yet.
    await page.locator('#logout').dispatchEvent('click');
    await expect(page.locator('#login')).toBeVisible();

    // A page that came back would ask for its widgets, and only their 401s would close it.
    const askedAfter: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/api/')) askedAfter.push(r.url()); });
    const answered = page.waitForResponse((r) => r.url().endsWith(`/api/${held}`));
    release();
    await (await answered).finished();
    // Nothing marks the moment the page has dropped it: give it time to slip up.
    await page.waitForTimeout(300);

    expect(askedAfter).toEqual([]);
    expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
    await expect(page.locator('#app')).toBeHidden();
    await expect(page.locator('body')).not.toHaveClass(/has-art/);
  });
}

// A draft typed just before logging out is saved after it, and refused. That
// refusal is about the old session: it mustn't undo the login that follows,
// whichever of the two answers comes first.
for (const first of ['the refusal', 'the login'] as const) {
  test(`a late 401 does not undo a login: ${first} comes first`, async ({ page }) => {
    let refuse: () => void = () => {};
    let letIn: () => void = () => {};
    const refused = new Promise<void>((resolve) => { refuse = resolve; });
    const allowed = new Promise<void>((resolve) => { letIn = resolve; });
    await page.route('**/api/login', async (route) => {
      const response = await route.fetch();
      await allowed;
      await route.fulfill({ response });
    });
    await page.route('**/api/note', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      await refused;
      await route.fulfill({ status: 401, json: { error: 'unauthorized' } });
    });
    const isDraft = (r: Request) => r.url().endsWith('/api/note') && r.method() === 'PUT';

    await page.goto('/');
    await expect(page.locator('#login')).toBeVisible();
    const sent = page.waitForRequest(isDraft);
    const answered = page.waitForResponse((r) => isDraft(r.request()));
    await page.locator('#note').dispatchEvent('input');
    await sent;
    await page.locator('#login-password').fill(password);
    await page.getByRole('button', { name: 'Войти' }).click();

    if (first === 'the login') {
      letIn();
      await expect(page.locator('#app')).toBeVisible();
    }
    refuse();
    await (await answered).finished();
    // As above, nothing marks the moment the page has dealt with it.
    await page.waitForTimeout(300);
    letIn();

    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#login')).toBeHidden();
  });
}
