import { expect, test } from '@playwright/test';
import {
  addInstructorToCourseViaApi, addQuestionToSessionViaApi, apiJson,
  createCourseViaApi, createQuestionViaApi, createSessionViaApi,
  expectNoCriticalAccessibilityViolations, loginViaUi, seedUsers,
} from './helpers.js';

const questionTypes = [
  { name: 'multiple-choice question', type: 0 },
  { name: 'true/false question', type: 1 },
  { name: 'short-answer question', type: 2 },
  { name: 'multi-select question', type: 3 },
  { name: 'numerical question', type: 4 },
  { name: 'slide', type: 6 },
];

for (const { name, type } of questionTypes) {
  for (const withVideo of [false, true]) {
    test(`a professor can reopen and edit a saved ${name} ${withVideo ? 'with' : 'without'} video`, async ({ page, request }) => {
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
      const options = type === 1
        ? [{ content: 'True', correct: false }, { content: 'False', correct: true }]
        : [0, 3].includes(type)
          ? [
            { content: '<p>First answer</p>', correct: type === 3 },
            { content: '<p>Second answer</p>', correct: true },
          ]
          : [];
      const solution = type === 6 ? '' : '<p>Explanation of the answer</p>';
      const question = await createQuestionViaApi(request, professor.token, {
        sessionId: session._id, courseId: course._id, type,
        content: '<p>Original prompt</p>', options, solution,
        sessionOptions: { points: type === 6 ? 0 : 3 },
        ...(type === 4 ? { correctNumerical: 42, toleranceNumerical: 0.5 } : {}),
      });
      await addQuestionToSessionViaApi(request, professor.token, session._id, question._id);

      await loginViaUi(page, professor.email, professor.password, /\/prof$/);
      await page.goto(`/prof/course/${course._id}/session/${session._id}`);
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      // Option editors follow the question-body editor and share its accessible name.
      const editor = page.getByRole('textbox', { name: 'Rich text editor', exact: true }).first();
      await expect(editor, pageErrors.join('\n')).toContainText('Original prompt');
      const embedUrl = 'https://www.youtube.com/embed/Iw6S_8N_LEU?start=42';
      await editor.getByText('Original prompt', { exact: false }).click();
      if (withVideo) {
        await editor.press('ControlOrMeta+End');
        await page.getByRole('button', { name: 'Show toolbar', exact: true }).first().click();
        await page.getByRole('button', { name: 'Video', exact: true }).click();
        await page.getByRole('textbox', { name: 'Video URL', exact: true }).fill('https://www.youtube.com/watch?v=Iw6S_8N_LEU&t=42s');
        await page.getByRole('button', { name: 'Insert video', exact: true }).click();
        await expect(editor.locator('iframe')).toHaveAttribute('src', embedUrl);
      } else {
        await editor.press('ControlOrMeta+Home');
        await editor.pressSequentially('Saved ');
      }
      await page.getByRole('button', { name: 'Close editor', exact: true }).click();
      await expect(editor).toHaveCount(0);

      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        await expect(editor, pageErrors.join('\n')).toBeVisible();
        if (withVideo) {
          await expect(editor.locator('iframe')).toHaveAttribute('src', embedUrl);
        } else {
          await expect(editor.locator('iframe')).toHaveCount(0);
          await expect(editor).toContainText('Saved ');
        }
        await expect(editor).toContainText('Original prompt');
        await editor.getByText('Original prompt', { exact: false }).click();
        await editor.press('ControlOrMeta+Home');
        await editor.pressSequentially('Updated ');
        await expect(editor.getByText('Original prompt', { exact: false }))
          .toHaveText(`${reload ? 'Updated Updated ' : 'Updated '}${withVideo ? '' : 'Saved '}Original prompt`);
        await page.getByRole('button', { name: 'Close editor', exact: true }).click();
        await expect(editor).toHaveCount(0);
        const saved = await apiJson(request, 'GET', `/questions/${question._id}`, { token: professor.token });
        expect(saved.response.status()).toBe(200);
        expect(saved.body.question.content).toContain(reload ? 'Updated Updated ' : 'Updated ');
        if (withVideo) expect(saved.body.question.content).toContain(embedUrl);
        else expect(saved.body.question.content).not.toContain('<iframe');
        expect(saved.body.question.type).toBe(type);
        expect(saved.body.question.solution).toBe(solution);
        expect(saved.body.question.sessionOptions.points).toBe(type === 6 ? 0 : 3);
        expect(saved.body.question.options.map(({ content, correct }) => ({ content, correct }))).toEqual(options);
        if (type === 4) {
          expect(saved.body.question.correctNumerical).toBe(42);
          expect(saved.body.question.toleranceNumerical).toBe(0.5);
        }
      }
      expect(pageErrors).toEqual([]);
      await expectNoCriticalAccessibilityViolations(page);
    });
  }
}
