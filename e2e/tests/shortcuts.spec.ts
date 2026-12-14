import { expect, test, type Page } from '@playwright/test';

// The page opens with the cursor in the search, so each test leaves it first.
async function open(page: Page) {
  await page.goto('/');
  await expect(page.locator('#q')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#q')).not.toBeFocused();
}

// For what the keyboard here can't do: a key held down, another layout.
const keydown = (page: Page, init: KeyboardEventInit) => page.evaluate((i) => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...i }));
}, init);

test('/ goes to the search, n to the note, and Esc leaves them', async ({ page }) => {
  await open(page);
  const q = page.locator('#q');
  const note = page.locator('#note');
  await expect(note).toBeEditable();
  const text = await note.inputValue();

  await page.keyboard.press('/');
  await expect(q).toBeFocused();
  await expect(q).toHaveValue(''); // the key itself isn't typed
  await page.keyboard.type('n/1?'); // and in a field they are only characters
  await expect(q).toHaveValue('n/1?');
  await expect(page.locator('#keys')).toBeHidden();

  // The first Esc closes the list that is open, the next one leaves the field.
  await page.locator('#engine-hint').click();
  await q.focus();
  await expect(page.locator('#prefixes')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#prefixes')).toBeHidden();
  await q.press('Escape');
  await expect(q).not.toBeFocused();

  await page.keyboard.press('n');
  await expect(note).toBeFocused();
  await expect(note).toHaveValue(text);
  await page.keyboard.press('Escape');
  await expect(note).not.toBeFocused();
});

test('a digit opens the bookmark in that place in a new tab', async ({ page, context }) => {
  await context.route('https://*.example/**', (route) => route.fulfill({ contentType: 'text/html', body: 'ok' }));
  await page.route('**/api/bookmarks', (route) => route.fulfill({
    json: ['one', 'two'].map((title, i) => ({ id: i + 1, title, url: `https://${title}.example/` })),
  }));
  await open(page);
  await expect(page.locator('#bookmarks a')).toHaveCount(2);

  const opened = context.waitForEvent('page');
  await page.keyboard.press('2');
  const tab = await opened;
  await tab.waitForURL('https://two.example/');
  await tab.close();

  // Nothing there, a browser's own shortcut, a key held down, or links that are being edited.
  const tabs: string[] = [];
  context.on('page', (p) => tabs.push(p.url()));
  await page.keyboard.press('9');
  await keydown(page, { key: '1', code: 'Digit1', metaKey: true });
  await keydown(page, { key: '1', code: 'Digit1', ctrlKey: true });
  await keydown(page, { key: '1', code: 'Digit1', repeat: true });
  await page.locator('#edit-toggle').click();
  await page.locator('#edit-toggle').focus();
  await page.keyboard.press('1');
  await page.waitForTimeout(300);
  expect(tabs).toEqual([]);
});

test('? lists the shortcuts, also on the Russian layout', async ({ page }) => {
  await open(page);
  const keys = page.getByRole('dialog', { name: 'Горячие клавиши' });
  await page.keyboard.press('?');
  await expect(keys).toBeVisible();
  await page.keyboard.press('n'); // not while the list is open
  await expect(page.locator('#note')).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(keys).toBeHidden();

  // The same keys there type other characters.
  await keydown(page, { key: ',', code: 'Slash' });
  await expect(keys).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть' }).click();
  await expect(keys).toBeHidden();
  await keydown(page, { key: 'т', code: 'KeyN' });
  await expect(page.locator('#note')).toBeFocused();
  await page.keyboard.press('Escape');
  await keydown(page, { key: '.', code: 'Slash' });
  await expect(page.locator('#q')).toBeFocused();
});

test('a shortcut held down types nothing into the field it leads to', async ({ page }) => {
  await open(page);
  const note = page.locator('#note');
  await expect(note).toBeEditable();
  const text = await note.inputValue();
  await page.keyboard.down('n');
  await page.keyboard.down('n'); // down again without up is a repeat
  await page.keyboard.down('n');
  await page.keyboard.up('n');
  await expect(note).toBeFocused();
  await expect(note).toHaveValue(text);
  await page.keyboard.type('nn'); // pressed afresh, it's a letter again
  await expect(note).not.toHaveValue(text);
  await note.fill(text);
});

test('suggestions that come after Esc do not open the list', async ({ page }) => {
  await page.route('**/api/suggest?*', async (route) => {
    await new Promise((done) => { setTimeout(done, 400); });
    await route.fulfill({ json: { suggestions: ['погода завтра'] } }).catch(() => {}); // called off
  });
  await page.goto('/');
  const asked = page.waitForRequest('**/api/suggest?*');
  await page.locator('#q').pressSequentially('погода');
  await asked;
  await page.keyboard.press('Escape');
  await page.waitForTimeout(700);
  await expect(page.locator('#suggestions')).toBeHidden();
});

test.describe('signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the shortcuts do nothing on the login screen', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#login')).toBeVisible();
    await page.getByRole('button', { name: 'Войти' }).focus();
    for (const key of ['?', 'n', '/']) await page.keyboard.press(key);
    await expect(page.locator('#keys')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Войти' })).toBeFocused();
  });
});
