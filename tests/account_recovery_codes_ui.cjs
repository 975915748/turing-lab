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
    assert(!localValues.includes(secondCode.replace(/-/g, '')));
    assert(!page.url().includes(secondCode));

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
    await resetForm.locator('[name="recovery_code"]').fill(secondCode);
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
    await usedCodeForm.locator('[name="recovery_code"]').fill(secondCode);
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
