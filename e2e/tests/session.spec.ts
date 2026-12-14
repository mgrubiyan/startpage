import { expect, test, type Page, type Route } from '@playwright/test';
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
    const { promise: loggedOut, resolve: release } = Promise.withResolvers<void>();
    // Fulfilled rather than continued: by then the server would answer 401, not
    // the 200 that was already on its way.
    for (const [name, answer] of Object.entries(late)) {
      await page.route(`**/api/${name}`, async (route) => {
        if (name === held) await loggedOut;
        await route.fulfill(answer);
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

// Without its settings the page opens with defaults, but not once logged out.
test('a request that fails after logging out does not bring the page back', async ({ page }) => {
  const settings = Promise.withResolvers<Route>();
  await page.route('**/api/settings', (route) => settings.resolve(route));

  expect((await page.request.post('/api/login', { data: { password } })).ok()).toBe(true);
  await page.goto('/');
  const held = await settings.promise;
  await page.locator('#logout').dispatchEvent('click');
  await expect(page.locator('#login')).toBeVisible();

  // As above: a page that came back is soon closed by its widgets' 401s.
  const askedAfter: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/')) askedAfter.push(r.url()); });
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/settings'));
  await held.abort();
  await failed;
  await page.waitForTimeout(300);

  expect(askedAfter).toEqual([]);
  await expect(page.locator('#app')).toBeHidden();
  await expect(page.locator('#login')).toBeVisible();
});

// A draft typed just before logging out is saved after it, and refused. That
// refusal is about the old session: it mustn't undo the login that follows,
// whichever of the two answers comes first.
for (const first of ['the refusal', 'the login'] as const) {
  test(`a late 401 does not undo a login: ${first} comes first`, async ({ page }) => {
    const draft = Promise.withResolvers<Route>();
    const login = Promise.withResolvers<Route>();
    await page.route('**/api/login', (route) => login.resolve(route));
    await page.route('**/api/note', (route) => (
      route.request().method() === 'PUT' ? draft.resolve(route) : route.continue()
    ));

    await page.goto('/');
    await expect(page.locator('#login')).toBeVisible();
    await page.locator('#note').dispatchEvent('input');
    const refused = await draft.promise;
    await page.locator('#login-password').fill(password);
    await page.getByRole('button', { name: 'Войти' }).click();
    const allowed = await login.promise;

    const refuse = async () => {
      await refused.fulfill({ status: 401, json: { error: 'unauthorized' } });
      await page.waitForTimeout(300); // as above
    };
    if (first === 'the refusal') await refuse();
    await allowed.continue();
    await expect(page.locator('#app')).toBeVisible();
    if (first === 'the login') await refuse();

    await expect(page.locator('#app')).toBeVisible();
    await expect(page.locator('#login')).toBeHidden();
  });
}

const logIn = async (page: Page) => {
  expect((await page.request.post('/api/login', { data: { password } })).ok()).toBe(true);
};

// Adds a task, opens the page and deletes the task there: the delete now waits behind its toast.
async function deleteTask(page: Page, title: string) {
  await logIn(page);
  expect((await page.request.post('/api/tasks', { data: { title } })).ok()).toBe(true);
  await page.goto('/');
  await page.locator('#tasks li', { hasText: title }).hover();
  await page.getByRole('button', { name: `Удалить задачу: ${title}` }).click();
  await expect(page.locator('#toast')).toContainText(title);
  await expect(page.locator('#toast')).toHaveAttribute('data-open', '');
}

test('a delete still waiting when the user logs out is carried out', async ({ page }) => {
  const title = `Отложенная ${Date.now()}`;
  await deleteTask(page, title);
  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.locator('#login')).toBeVisible();
  await expect(page.locator('#toast')).not.toHaveAttribute('data-open');

  await logIn(page);
  const tasks: { title: string }[] = await (await page.request.get('/api/tasks')).json();
  expect(tasks.map((t) => t.title)).not.toContain(title);
});

test('a delete still waiting when the session runs out is called off', async ({ page }) => {
  const title = `Возвращённая ${Date.now()}`;
  await deleteTask(page, title);
  await page.request.post('/api/logout', { data: {} });
  const deletes: string[] = [];
  page.on('request', (r) => { if (r.method() === 'DELETE') deletes.push(r.url()); });
  await page.locator('#note').dispatchEvent('input'); // its save is the first to be refused
  await expect(page.locator('#login')).toBeVisible();
  await expect(page.locator('#toast')).not.toHaveAttribute('data-open');

  await page.locator('#login-password').fill(password);
  await page.getByRole('button', { name: 'Войти' }).click();
  const task = page.locator('#tasks li', { hasText: title });
  await expect(task).toBeVisible();
  await page.waitForTimeout(5500); // the undo time, with nothing to come of it
  expect(deletes).toEqual([]);
  await expect(task).toBeVisible();

  for (const t of await (await page.request.get('/api/tasks')).json()) {
    if (t.title === title) await page.request.delete(`/api/tasks/${t.id}`);
  }
});

test('logging out closes the page in the other tabs too', async ({ page, context }) => {
  await logIn(page);
  const other = await context.newPage();
  const tasks = Promise.withResolvers<Route>();
  await other.route('**/api/tasks', (route) => tasks.resolve(route));
  await other.goto('/');
  const held = await tasks.promise;
  await page.goto('/');
  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.getByRole('button', { name: 'Выйти' }).click();

  await expect(page.locator('#login')).toBeVisible();
  await expect(other.locator('#login')).toBeVisible();
  // What that tab had asked for isn't kept either.
  await held.fulfill(late.tasks);
  await other.waitForTimeout(300);
  expect(await other.evaluate(() => Object.keys(localStorage))).toEqual([]);
});
