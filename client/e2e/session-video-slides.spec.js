import { expect, test } from '@playwright/test';
import {
  addInstructorToCourseViaApi, addQuestionToSessionViaApi, apiJson,
  createCourseViaApi, createQuestionViaApi, createSessionViaApi,
  expectNoCriticalAccessibilityViolations, loginViaUi, seedUsers,
} from './helpers.js';

test('a professor can reopen and edit a saved video slide', async ({ page, request }) => {
  // Exercise the editor without depending on YouTube playback or third-party scripts.
  await page.route('https://www.youtube.com/**', (route) => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Test video</title>',
  }));
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const { admin, professor } = await seedUsers(request, { student: false });
  const course = await createCourseViaApi(request, admin.token);
  await addInstructorToCourseViaApi(request, admin.token, course._id, professor.user._id);
  const session = await createSessionViaApi(request, professor.token, course._id);
  const slide = await createQuestionViaApi(request, professor.token, {
    sessionId: session._id, courseId: course._id, type: 6,
    content: '<p>Watch this video</p>', options: [],
  });
  await addQuestionToSessionViaApi(request, professor.token, session._id, slide._id);

  await loginViaUi(page, professor.email, professor.password, /\/prof$/);
  await page.goto(`/prof/course/${course._id}/session/${session._id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Rich text editor', exact: true });
  await expect(editor).toContainText('Watch this video');
  await editor.press('ControlOrMeta+End');
  await page.getByRole('button', { name: 'Show toolbar', exact: true }).click();
  await page.getByRole('button', { name: 'Video', exact: true }).click();
  await page.getByRole('textbox', { name: 'Video URL', exact: true }).fill('https://www.youtube.com/watch?v=Iw6S_8N_LEU&t=42s');
  await page.getByRole('button', { name: 'Insert video', exact: true }).click();
  const embedUrl = 'https://www.youtube.com/embed/Iw6S_8N_LEU?start=42';
  await expect(editor.locator('iframe')).toHaveAttribute('src', embedUrl);
  await page.getByRole('button', { name: 'Close editor', exact: true }).click();
  await expect(editor).toHaveCount(0);

  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editor, pageErrors.join('\n')).toBeVisible();
    await expect(editor.locator('iframe')).toHaveAttribute('src', embedUrl);
    await expect(editor).toContainText('Watch this video');
    await editor.press('ControlOrMeta+Home');
    await editor.pressSequentially('Updated ');
    await page.getByRole('button', { name: 'Close editor', exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = await apiJson(request, 'GET', `/questions/${slide._id}`, { token: professor.token });
    expect(saved.response.status()).toBe(200);
    expect(saved.body.question.content).toContain('Updated ');
    expect(saved.body.question.content).toContain(embedUrl);
  }
  expect(pageErrors).toEqual([]);
  await expectNoCriticalAccessibilityViolations(page);
});
