const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright-core');

const site = process.argv[2];
const artifacts = path.resolve(__dirname, '../artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const savedUrl = 'https://93.184.216.34/v1';

(async () => {
  const options = { headless: true };
  if (process.env.PLAYWRIGHT_CHANNEL !== 'default') options.channel = process.env.PLAYWRIGHT_CHANNEL || 'msedge';
  const browser = await chromium.launch(options);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));

  const profiles = async () => (await (await page.request.get(site + '/api/me/models')).json()).models;
  const submit = async (form, method, endpoint) => {
    const response = page.waitForResponse(r => r.url() === site + endpoint && r.request().method() === method);
    await form.locator('[type="submit"]').click();
    return response;
  };
  const create = page.locator('form[data-form="personal-model-create"]');
  const edit = page.locator('form[data-form="personal-model-edit"]');
  const selectSection = async section => {
    const menu=page.locator('[data-action="profile-menu"]');
    if(await menu.count()&&await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
    const target=section==='model-create'?'models':section;
    await page.locator('[data-profile-section="' + target + '"]').click();
    if(section==='model-create'){
      const form=page.locator('form[data-form="personal-model-create"]');
      if(!(await form.count()))await page.locator('[data-action="toggle-model-create"]').click();
      await form.waitFor();
    }
  };

  async function rejects(form, method, endpoint, url, reason) {
    const field = form.locator('input[name="base_url"]');
    await field.fill(url);
    const result = await submit(form, method, endpoint);
    assert.equal(result.status(), 422);
    const detail = (await result.json()).detail;
    assert.match(detail, reason);
    const error = form.locator('[data-base-url-error]');
    await error.waitFor();
    assert.match(await error.innerText(), reason);
    assert.equal(await field.inputValue(), url);
    assert.equal(await page.locator('#toast.visible').filter({ hasText: /配置已(保存|更新)/ }).count(), 0);
    assert.equal(await field.getAttribute('aria-invalid'), 'true');
    assert.equal(await field.evaluate(el => el === document.activeElement), true);
    assert.match(await error.innerText(), /未保存/);
    await page.waitForFunction(el => getComputedStyle(el).borderTopColor ===
      getComputedStyle(el.form.querySelector('[data-base-url-error]')).color, await field.elementHandle());
    console.log(method, url, result.status(), '→', await error.innerText());
  }

  try {
    const login = await page.request.post(site + '/api/login', {
      data: { username: 'browser_admin', password: 'browser-password' },
    });
    assert.equal(login.status(), 200);
    await page.goto(site+'/#profile?section=model-create');
    await create.waitFor();
    assert.equal(await page.locator('[data-profile-section="models"]').getAttribute('aria-current'),'page');
    await create.locator('[name="name"]').fill('已保存配置');
    await create.locator('[name="model"]').fill('local-fixture');
    await create.locator('[name="api_key"]').fill('fixture-only-key');
    await rejects(create, 'POST', '/api/me/models', 'http://127.0.0.1:3000', /必须是 HTTPS/);
    assert.deepEqual(await profiles(), []);

    await page.screenshot({ path: path.join(artifacts, 'model-base-url-create-rejection.png') });
    // Reopening a section re-renders the form, but the draft is still rejected/unsaved.
    await selectSection('models');
    await selectSection('model-create');
    assert.equal(await create.locator('[name="base_url"]').inputValue(), 'http://127.0.0.1:3000');
    assert.equal(await create.locator('[data-base-url-error]').isVisible(), true);

    await create.locator('[name="base_url"]').fill(savedUrl);
    assert.equal(await create.locator('[data-base-url-error]').isVisible(), false);
    assert.equal((await submit(create, 'POST', '/api/me/models')).status(), 200);
    await page.locator('#toast.visible').filter({ hasText: '个人模型配置已保存' }).waitFor();
    const [saved] = await profiles();
    assert.equal(saved.base_url, savedUrl);
    await selectSection('models');
    await page.locator('#toast.visible').waitFor({ state: 'hidden' });
    await page.locator('details[data-model-config] summary').click();
    await edit.locator('[name="name"]').fill('不应被保存');
    await rejects(edit, 'PUT', '/api/me/models/' + saved.id, 'https://127.0.0.1:3000', /非公网/);
    await rejects(edit, 'PUT', '/api/me/models/' + saved.id, 'https://[::1]:3000', /非公网/);
    assert.deepEqual(await profiles(), [saved]);
    await page.getByText('已保存的 Base URL：' + savedUrl).waitFor();
    await edit.locator('[data-model-edit-draft]').waitFor();
    await page.locator('details[data-model-config]').screenshot({
      path: path.join(artifacts, 'model-base-url-edit-rejection.png'),
    });
    await page.reload();
    await page.locator('details[data-model-config] summary').click();
    assert.equal(await edit.locator('[name="base_url"]').inputValue(), savedUrl);
    assert.equal(await edit.locator('[name="name"]').inputValue(), '已保存配置');
    assert.deepEqual(await profiles(), [saved]);
    assert.deepEqual(errors, []);
    console.log('POST/PUT drafts not persisted; reloaded list retains the original profile');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
