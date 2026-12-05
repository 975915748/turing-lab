// Real-browser acceptance for one-time account recovery codes.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const [site] = process.argv.slice(2);

(async () => {
  const browserOptions = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') browserOptions.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  const browser = await chromium.launch(browserOptions);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    await page.goto(site);
    await page.getByRole('button', { name: '注册账号', exact: true }).click();
    await page.locator('form[data-form="register"] [name="username"]').fill('RecoveryBrowserTest');
    await page.locator('form[data-form="register"] [name="password"]').fill('browser-password');
    await page.locator('form[data-form="register"] button[type="submit"]').click();
    await page.locator('#accountUid').waitFor();
    const uid = (await page.locator('#accountUid').textContent()).match(/TL\d{8,}/)?.[0];
    assert(uid, 'UID should be visible after registration');

    await page.locator('#globalProfile').click();
    await page.locator('#accountRecoveryRegion').waitFor();
    await page.waitForFunction(() => state.accountRecoveryStatus && !state.accountRecoveryStatus.error);
    assert.equal(await page.locator('[data-profile-section="recovery"]').count(), 0);
    assert.equal(await page.locator('#accountRecoverySaveText').count(), 0);

    await page.locator('#accountRecoveryCurrentPassword').fill('browser-password');
    await page.locator('[data-action="recovery-generate"]').click();
    await page.locator('#accountRecoverySaveText').waitFor();
    const firstText = await page.locator('#accountRecoverySaveText').inputValue();
    assert(firstText.includes('UID：' + uid));
    const firstCode = firstText.match(/恢复码：([0-9a-f-]+)/)?.[1];
    assert(firstCode && /^[0-9a-f]{8}(?:-[0-9a-f]{8}){7}$/.test(firstCode));
    assert.equal(await page.locator('[data-action="recovery-generate"]').isDisabled(), false,
      'generation controls must unlock after a successful response');

    await page.locator('[data-action="recovery-copy"]').click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(copied, firstText);

    page.once('dialog', dialog => dialog.accept());
    await page.locator('#accountRecoveryCurrentPassword').fill('browser-password');
    const rotationResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/me/recovery') &&
      response.request().method() === 'POST' &&
      response.status() === 200
    );
    await page.locator('[data-action="recovery-generate"]').click();
    await rotationResponse;
    await page.waitForFunction(previousText => {
      const field = document.querySelector('#accountRecoverySaveText');
      return !!field && field.value !== previousText;
    }, firstText);
    const secondText = await page.locator('#accountRecoverySaveText').inputValue();
    const secondCode = secondText.match(/恢复码：([0-9a-f-]+)/)?.[1];
    assert(secondCode && secondCode !== firstCode);

    // Region-wide single-flight: a revoke event during a delayed rotation is ignored.
    let releaseInterleavedRotation;
    const interleavedRotationGate = new Promise(resolve => { releaseInterleavedRotation = resolve; });
    let interleavedPosts = 0, interleavedDeletes = 0, signalInterleavedPost;
    const interleavedPostSeen = new Promise(resolve => { signalInterleavedPost = resolve; });
    await page.route('**/api/me/recovery', async route => {
      const method = route.request().method();
      if (method === 'POST') {
        interleavedPosts += 1; signalInterleavedPost();
        await interleavedRotationGate; await route.continue();
      } else if (method === 'DELETE') {
        interleavedDeletes += 1; await route.continue();
      } else await route.continue();
    });
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#accountRecoveryCurrentPassword').fill('browser-password');
    const interleavedResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/me/recovery') &&
      response.request().method() === 'POST' && response.status() === 200
    );
    await page.locator('[data-action="recovery-generate"]').click();
    await interleavedPostSeen;
    assert.equal(interleavedPosts, 1);
    assert.equal(await page.locator('[data-action="recovery-revoke"]').isDisabled(), true);
    assert.equal(await page.locator('[data-action="recovery-generate"]').isDisabled(), true);
    await page.evaluate(() => document.querySelector('[data-action="recovery-revoke"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(interleavedDeletes, 0, 'revoke must not overlap a pending generation');
    releaseInterleavedRotation();
    await interleavedResponse;
    await page.waitForFunction(previousText => {
      const field = document.querySelector('#accountRecoverySaveText');
      return !!field && field.value !== previousText && state.accountRecoveryOperation === null;
    }, secondText);
    const thirdText = await page.locator('#accountRecoverySaveText').inputValue();
    const thirdCode = thirdText.match(/恢复码：([0-9a-f-]+)/)?.[1];
    assert(thirdCode && thirdCode !== secondCode);
    assert.equal(await page.locator('[data-action="recovery-generate"]').isDisabled(), false);
    assert.equal(await page.locator('[data-action="recovery-revoke"]').isDisabled(), false);
    await page.unroute('**/api/me/recovery');

    // Leaving and re-entering settings invalidates the in-flight one-time-code response.
    let releaseStaleRotation, signalStalePost;
    const staleRotationGate = new Promise(resolve => { releaseStaleRotation = resolve; });
    const stalePostSeen = new Promise(resolve => { signalStalePost = resolve; });
    await page.route('**/api/me/recovery', async route => {
      if (route.request().method() === 'POST') {
        signalStalePost(); await staleRotationGate;
      }
      await route.continue();
    });
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#accountRecoveryCurrentPassword').fill('browser-password');
    const staleResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/me/recovery') &&
      response.request().method() === 'POST' && response.status() === 200
    );
    await page.locator('[data-action="recovery-generate"]').click();
    await stalePostSeen;
    await page.locator('[data-profile-section="friends"]').click();
    await page.locator('[data-profile-section="basic"]').click();
    releaseStaleRotation();
    await staleResponse;
    await page.waitForFunction(() =>
      state.accountRecoveryOperation === null && state.accountRecoveryStatus?.has_code === true
    );
    assert.equal(await page.locator('#accountRecoverySaveText').count(), 0,
      'a stale one-time recovery code must never be displayed');
    await page.unroute('**/api/me/recovery');

    // Create a fresh credential after intentionally discarding the stale response.
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#accountRecoveryCurrentPassword').fill('browser-password');
    const finalGenerateResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/me/recovery') &&
      response.request().method() === 'POST' && response.status() === 200
    );
    await page.locator('[data-action="recovery-generate"]').click();
    await finalGenerateResponse;
    await page.waitForFunction(previousText => {
      const field = document.querySelector('#accountRecoverySaveText');
      return !!field && field.value !== previousText && state.accountRecoveryOperation === null;
    }, thirdText);
    const finalText = await page.locator('#accountRecoverySaveText').inputValue();
    const finalCode = finalText.match(/恢复码：([0-9a-f-]+)/)?.[1];
    assert(finalCode && finalCode !== thirdCode);

    const oldCodeResponse = await page.request.post(site + '/api/account-recovery/reset', {
      data: { uid, recovery_code: firstCode, new_password: 'should-not-work', confirm_password: 'should-not-work' },
    });
    assert.equal(oldCodeResponse.status(), 400);
    assert.equal((await oldCodeResponse.json()).detail, '恢复信息无效或已失效。');

    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => Promise.reject(new Error('clipboard blocked')),
      });
    });
    await page.locator('[data-action="recovery-copy"]').click();
    await page.locator('#toast').filter({ hasText: '复制失败' }).waitFor();

    await page.reload();
    await page.locator('#globalProfile').waitFor();
    if (!(await page.locator('#accountRecoveryRegion').count())) {
      await page.locator('#globalProfile').click();
    }
    await page.locator('#accountRecoveryRegion').waitFor();
    await page.waitForFunction(() => state.accountRecoveryStatus?.has_code === true);
    assert.equal(await page.locator('#accountRecoverySaveText').count(), 0);
    const localValues = await page.evaluate(() => Object.values(localStorage).join('\n'));
    assert(!localValues.includes(finalCode.replace(/-/g, '')));
    assert(!page.url().includes(finalCode));

    await page.locator('[data-action="profile-logout"]').click();
    await page.locator('form[data-form="login"]').waitFor();
    await page.getByRole('button', { name: '注册账号', exact: true }).click();
    await page.locator('form[data-form="register"] [name="username"]').fill('RecoverySwitchTest');
    await page.locator('form[data-form="register"] [name="password"]').fill('other-browser-password');
    await page.locator('form[data-form="register"] button[type="submit"]').click();
    await page.locator('#accountUid').waitFor();
    await page.locator('#globalProfile').click();
    await page.locator('#accountRecoveryRegion').waitFor();
    await page.waitForFunction(() => state.accountRecoveryStatus?.has_code === false);
    assert.equal(await page.locator('#accountRecoverySaveText').count(), 0);

    await page.locator('[data-action="profile-logout"]').click();
    await page.locator('form[data-form="login"]').waitFor();
    await page.locator('[data-action="toggle-account-recovery"]').click();
    const resetForm = page.locator('form[data-form="account-recovery-reset"]');
    await resetForm.locator('[name="uid"]').fill(uid);
    await resetForm.locator('[name="recovery_code"]').fill(finalCode);
    await resetForm.locator('[name="new_password"]').fill('recovered-password');
    await resetForm.locator('[name="confirm_password"]').fill('recovered-password');
    const recoverySuccess = page.waitForResponse(r => r.url().includes('/api/account-recovery/reset') && r.status() === 200);
    await resetForm.locator('button[type="submit"]').click();
    await recoverySuccess;
    await page.locator('form[data-form="login"]').waitFor();
    await page.locator('#toast').filter({ hasText: '密码已恢复' }).waitFor();

    const loginForm = page.locator('form[data-form="login"]');
    await loginForm.locator('[name="uid"]').fill(uid);
    await loginForm.locator('[name="password"]').fill('browser-password');
    const oldPasswordFailure = page.waitForResponse(r => r.url().includes('/api/login') && r.status() === 401);
    await loginForm.locator('button[type="submit"]').click();
    await oldPasswordFailure;
    assert.equal(await page.locator('#accountUid').count(), 0);

    await loginForm.locator('[name="password"]').fill('recovered-password');
    const newPasswordSuccess = page.waitForResponse(r => r.url().includes('/api/login') && r.status() === 200);
    await loginForm.locator('button[type="submit"]').click();
    await newPasswordSuccess;
    await page.locator('#accountUid').waitFor();

    await page.locator('#globalProfile').click();
    await page.locator('[data-action="profile-logout"]').click();
    await page.locator('form[data-form="login"]').waitFor();
    await page.locator('[data-action="toggle-account-recovery"]').click();
    const usedCodeForm = page.locator('form[data-form="account-recovery-reset"]');
    await usedCodeForm.locator('[name="uid"]').fill(uid);
    await usedCodeForm.locator('[name="recovery_code"]').fill(finalCode);
    await usedCodeForm.locator('[name="new_password"]').fill('another-password');
    await usedCodeForm.locator('[name="confirm_password"]').fill('another-password');
    const usedCodeFailure = page.waitForResponse(r => r.url().includes('/api/account-recovery/reset') && r.status() === 400);
    await usedCodeForm.locator('button[type="submit"]').click();
    await usedCodeFailure;
    await usedCodeForm.filter({ hasText: '恢复信息无效或已失效' }).waitFor();

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
