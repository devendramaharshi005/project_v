import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';

const FIXTURES = path.resolve(import.meta.dirname, '../../fixtures');
const fixture = (name: string) => path.join(FIXTURES, name);
const run = Date.now();
const alice = { email: `alice-${run}@example.com`, password: 'correct horse battery' };
const bob = { email: `bob-${run}@example.com`, password: 'another good passphrase' };

test.describe.configure({ mode: 'serial' });

async function signUp(page: Page, user: { email: string; password: string }) {
  await page.goto('/register');
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByTestId('current-user')).toHaveText(user.email);
}

async function signIn(page: Page, user: { email: string; password: string }) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId('current-user')).toHaveText(user.email);
}

const docItem = (page: Page, name: string) => page.getByTestId('document-item').filter({ hasText: name });

async function upload(page: Page, ...names: string[]) {
  await page.getByTestId('upload-input').setInputFiles(names.map(fixture));
  await expect(page.getByTestId('staged-pdf')).toHaveCount(names.length);
  await page.getByRole('button', { name: 'Send attachments' }).click();
}

async function ask(page: Page, question: string) {
  const before = await page.getByTestId('answer').count();
  await page.getByLabel('Your question').fill(question);
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.getByTestId('answer')).toHaveCount(before + 1);
  return page.getByTestId('answer').last();
}

test('unauthenticated visitors are sent to the login page', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  const api = await page.request.get('/api/v1/documents');
  expect(api.status()).toBe(401);
});

test('signup, upload, grounded answers with page citations, table lookup and abstention', async ({ page }) => {
  await signUp(page, alice);
  await expect(page.getByText('No documents yet')).toBeVisible();

  await upload(page, 'handbook.pdf', 'pricing-table.pdf');
  await expect(docItem(page, 'handbook.pdf').getByText('Ready')).toBeVisible();
  await expect(docItem(page, 'pricing-table.pdf').getByText('Ready')).toBeVisible();

  const answer = await ask(page, 'What is the monthly internet stipend for remote employees?');
  await expect(answer).toContainText('$85');
  const citation = answer.getByTestId('citation').first();
  await expect(citation).toContainText('handbook.pdf · page 2');
  await expect(citation).toContainText('internet stipend of $85');

  await citation.click();
  const frame = page.getByTestId('preview').locator('iframe');
  await expect(frame).toHaveAttribute('src', /\/api\/v1\/documents\/[0-9a-f-]+\/file\?versionId=[0-9a-f-]+#page=2$/);
  const pdf = await page.request.get((await frame.getAttribute('src'))!.replace(/#.*$/, ''));
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()['content-type']).toBe('application/pdf');
  await page.getByRole('button', { name: 'Close preview' }).click();

  const table = await ask(page, 'What is the monthly price of the Enterprise plan?');
  await expect(table).toContainText('Monthly price: $480.00');
  await expect(table.getByTestId('citation').first()).toContainText('pricing-table.pdf · page 2');

  const unknown = await ask(page, 'Who won the 1998 football world cup final?');
  await expect(unknown).toContainText('Not enough evidence');
  await expect(unknown.getByTestId('citation')).toHaveCount(0);
});

test('unsupported and corrupt uploads produce controlled errors', async ({ page }) => {
  await signIn(page, alice);
  await upload(page, 'not-a-pdf.pdf');
  await expect(page.getByText('not-a-pdf.pdf: Only PDF files are supported')).toBeVisible();
  await upload(page, 'corrupt.pdf');
  await expect(docItem(page, 'corrupt.pdf').getByText('Failed')).toBeVisible();
  await expect(docItem(page, 'corrupt.pdf')).toContainText('corrupt or not a valid PDF');
  page.once('dialog', (d) => d.accept());
  await docItem(page, 'corrupt.pdf').getByRole('button', { name: 'Delete corrupt.pdf' }).click();
  await expect(docItem(page, 'corrupt.pdf')).toHaveCount(0, { timeout: 30_000 });
});

test('privacy isolation: another user sees nothing and cannot fetch foreign files', async ({ page, browser }) => {
  await signIn(page, alice);
  const docs = (await (await page.request.get('/api/v1/documents')).json()).documents as { id: string; name: string }[];
  const handbook = docs.find((d) => d.name === 'handbook.pdf')!;

  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await signUp(other, bob);
  await expect(other.getByText('No documents yet')).toBeVisible();
  await expect(other.getByLabel('Your question')).toBeDisabled();
  for (const url of [`/api/v1/documents/${handbook.id}`, `/api/v1/documents/${handbook.id}/file`]) {
    const res = await other.request.get(url);
    expect(res.status()).toBe(404);
    expect(await res.text()).not.toContain('handbook');
  }
  await ctx.close();
});

test('replacement uses only the new version; deletion removes dependent answers', async ({ page }) => {
  await signIn(page, alice);
  await upload(page, 'contract-v1.pdf');
  await expect(docItem(page, 'contract-v1.pdf').getByText('Ready')).toBeVisible();
  await page.getByRole('button', { name: 'New chat' }).click();
  const q = 'How many days written notice is required to terminate the agreement?';
  await expect(await ask(page, q)).toContainText('30 days');

  page.once('dialog', (d) => d.accept());
  await docItem(page, 'contract-v1.pdf').getByRole('button', { name: 'Replace contract-v1.pdf' }).click();
  await page.getByTestId('replace-input').setInputFiles(fixture('contract-v2.pdf'));
  await expect(docItem(page, 'contract-v1.pdf')).toContainText('v2');
  await expect(docItem(page, 'contract-v1.pdf').getByText('Ready')).toBeVisible();
  await expect(page.getByTestId('stale-label')).toBeVisible();

  const after = await ask(page, q);
  await expect(after).toContainText('60 days');
  await expect(after).not.toContainText('30 days');

  page.once('dialog', (d) => d.accept());
  await docItem(page, 'contract-v1.pdf').getByRole('button', { name: 'Delete contract-v1.pdf' }).click();
  await expect(docItem(page, 'contract-v1.pdf')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText('This answer was removed because a source document was deleted.')).toHaveCount(2);
});

test('mobile layout exposes the sidebar as a drawer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, alice);
  await page.getByRole('button', { name: 'Open sidebar' }).click();
  await expect(page.getByRole('dialog', { name: 'Sidebar' }).getByText('handbook.pdf')).toBeVisible();
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(page.getByRole('dialog', { name: 'Sidebar' })).toHaveCount(0);
});
