import { expect, test } from '@playwright/test';

test('stage and remove locally, cap at five, then ask after indexing', async ({ page }) => {
  const calls: string[] = [];
  const documents: { id: string; name: string; status: string }[] = [];
  let asked: string[] | undefined;
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/auth/me')) return route.fulfill({ json: { user: { email: 'test@example.com' } } });
    if (req.method() === 'GET') return route.fulfill({ json: { documents, conversations: [], messages: [] } });
    if (path.endsWith('/conversations')) return route.fulfill({ json: { conversation: { id: 'chat' } } });
    if (path.endsWith('/messages')) {
      asked = req.postDataJSON().documentIds;
      return route.fulfill({ status: 503, json: {} });
    }
    const files = [...(req.postDataBuffer()?.toString() ?? '').matchAll(/filename="([^"]+)"/g)];
    const check = path.endsWith('/check');
    calls.push(`${check ? 'check' : 'upload'} ${files.length}`);
    const results = files.map(([, filename]) => {
      if (check) return { outcome: 'new', filename };
      const document = { id: filename!, name: filename!, status: 'PROCESSING' };
      documents.push(document);
      return { outcome: 'accepted', filename, document };
    });
    await route.fulfill({ json: { results } });
  });
  await page.goto('/');
  const input = page.getByTestId('upload-input');
  const send = page.getByRole('button', { name: 'Send attachments' });
  await input.evaluate((element) => {
    const transfer = new DataTransfer();
    const pdf = (count: number) => {
      const kids = Array.from({ length: count }, (_, i) => `${i + 3} 0 R`).join(' ');
      const pages = Array.from({ length: count }, (_, i) =>
        `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\nendobj\n`).join('');
      return `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count ${count} /Kids [${kids}] >>\nendobj\n${pages}trailer\n<< /Root 1 0 R >>\n%%EOF`;
    };
    for (const count of [2000, 2001]) transfer.items.add(new File([pdf(count)], `${count}.pdf`));
    transfer.items.add(new File([new Uint8Array(30 * 1024 * 1024 + 1)], 'large.pdf'));
    element.closest('form')!.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  });
  await expect(page.locator('form').getByRole('alert')).toContainText('30 MB');
  await expect(page.locator('form').getByRole('alert')).toContainText('2,000-page limit');
  await expect(page.locator('[data-testid="staged-pdf"].bg-red-50')).toHaveCount(2);
  await expect(send).toBeDisabled();
  await page.getByRole('button', { name: 'Remove attachment large.pdf' }).click();
  await expect(send).toBeDisabled();
  await page.getByRole('button', { name: 'Remove attachment 2001.pdf' }).click();
  await expect(send).toBeEnabled();
  await page.getByRole('button', { name: 'Remove attachment 2000.pdf' }).click();
  const files = Array.from({ length: 7 }, (_, i) => ({
    name: `file-${i}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4'),
  }));
  await page.getByTestId('upload-input').setInputFiles(files);
  await expect(page.getByTestId('staged-pdf')).toHaveCount(5);
  await expect(page.getByText(/Skipped 2 extra files/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Attach PDFs' })).toBeDisabled();
  await page.getByRole('button', { name: 'Remove attachment file-0.pdf' }).click();
  await page.getByTestId('upload-input').setInputFiles(files.slice(5));
  await expect(page.getByTestId('staged-pdf')).toHaveCount(5);
  await expect(page.getByText(/Skipped 1 extra file/)).toBeVisible();
  await page.getByLabel('Your question').fill('What changed?');
  expect(calls).toEqual([]);
  await page.getByRole('button', { name: 'Send attachments' }).click();
  await expect(page.getByText(/Indexing PDFs/)).toBeVisible();
  expect(calls).toEqual(['check 5', 'upload 5']);
  expect(asked).toBeUndefined();
  for (const doc of documents) doc.status = 'READY';
  await expect.poll(() => asked).toEqual(files.slice(1, 6).map((file) => file.name));
});
