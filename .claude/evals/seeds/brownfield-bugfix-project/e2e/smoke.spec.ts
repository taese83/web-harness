import AxeBuilder from '@axe-core/playwright'
import {expect, test} from '@playwright/test'

test('홈 화면이 오류 없이 접근 가능하다', async ({page}) => {
  const consoleErrors: string[] = []
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  await page.goto('/')
  await expect(page.getByRole('heading', {level: 1})).toBeVisible()
  const accessibility = await new AxeBuilder({page}).options({rules: {'target-size': {enabled: true}}}).analyze()
  expect(accessibility.violations).toEqual([])
  expect(consoleErrors).toEqual([])
})
