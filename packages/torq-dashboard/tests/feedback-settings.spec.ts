/**
 * Settings → Projects and Settings → Feedback (docs/designs/dashboard.md, Settings; PR 21's console half). Most tests
 * read the API from tests/feedback-mock.ts, which answers the way the server does, keeps every request and can hold a
 * write, so a test can look at the page while the server is still thinking. The last ones use the real server for what
 * it decides itself: who can open the sections, and what a write leaves in the audit log.
 */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { resetDb } from './fixtures/reset'
import { mockFeedbackSettings, written } from './feedback-mock'
import { ORIGIN, fixClock, layer, settle, signIn } from './screens'

const confirm = (page: Page) => layer(page).locator('[data-slot="confirm"]')
const toast = (page: Page, text: string | RegExp) => page.locator('[data-slot="toast"]').filter({ hasText: text })
/** What a member sees: the table on a desktop, the cards on a phone. */
const row = (page: Page, appId: string): Locator => page.locator(`[data-project="${appId}"]:visible`)
const feedbackSwitch = (page: Page, appId: string) => page.locator(`[data-project-feedback="${appId}"]:visible`)
const errorSwitch = (page: Page, appId: string) => page.locator(`[data-project-error-reports="${appId}"]:visible`)

async function go(page: Page, path: string, role: 'owner' | 'viewer' = 'owner'): Promise<void> {
  await fixClock(page.context())
  await signIn(page.context(), role)
  await page.goto(`${ORIGIN}${path}`)
  await page.waitForSelector('h1', { timeout: 15_000 })
  await settle(page)
}

test.describe('Settings → Projects, with the API mocked', () => {
  test('lists each project with its name or app id, its channels and its feedback switch', async ({ page }) => {
    await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible()

    // An unnamed project shows its app id; a named one shows the name with the app id under it.
    await expect(row(page, 'my-app')).toContainText('my-app')
    await expect(row(page, 'my-app').locator('[data-slot="project-app-id"]')).toHaveCount(0)
    await expect(row(page, 'field-app')).toContainText('Field app')
    await expect(row(page, 'field-app')).toContainText('field-app')
    await expect(row(page, 'my-app')).toContainText(/3( channels)?/)
    await expect(row(page, 'field-app')).toContainText(/2( channels)?/)
    await expect(feedbackSwitch(page, 'my-app')).toBeChecked()
    await expect(feedbackSwitch(page, 'field-app')).not.toBeChecked()
    await expect(feedbackSwitch(page, 'field-app')).toHaveAccessibleName('Feedback for Field app')
  })

  test('turning feedback on asks first, says who is affected, and the switch moves only after the server answers', async ({
    page,
  }) => {
    const api = await mockFeedbackSettings(page, { settings: { retentionDays: 90 } })
    await go(page, '/settings/projects')
    const release = api.hold('put')
    await feedbackSwitch(page, 'field-app').click()

    await expect(layer(page).getByRole('heading', { name: 'Turn on feedback for Field app?' })).toBeVisible()
    // The retention is the deployment's own, not the default.
    await expect(
      layer(page).getByText(
        'App users can send reports, with a screenshot, from inside the app. Reports are kept for 90 days.',
      ),
    ).toBeVisible()
    await expect(layer(page).getByText('Tell your app users what you collect.')).toBeVisible()
    const link = layer(page).getByRole('link', { name: 'What to tell app users' })
    await expect(link).toHaveAttribute('href', /\/docs\/feedback\/#what-to-tell-your-app-users$/)
    // Cancel has the first focus, as in every confirmation, and a cancelled one changes nothing.
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    expect(written(api)).toHaveLength(0)
    await expect(feedbackSwitch(page, 'field-app')).not.toBeChecked()

    await confirm(page).click()
    // In flight: the button says so, and the switch has not moved.
    await expect(confirm(page)).toHaveAttribute('aria-busy', 'true')
    await expect(feedbackSwitch(page, 'field-app')).not.toBeChecked()
    release()
    await expect(layer(page)).toHaveCount(0)
    await expect(toast(page, 'Feedback on for Field app.')).toBeVisible()
    await expect(feedbackSwitch(page, 'field-app')).toBeChecked()
    expect(written(api)).toEqual([
      { method: 'PUT', path: '/v1/dash/projects/field-app', body: { feedbackEnabled: true } },
    ])
  })

  test('turning feedback off asks first, and Cancel leaves it on', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    await feedbackSwitch(page, 'my-app').click()
    await expect(layer(page).getByRole('heading', { name: 'Turn off feedback for my-app?' })).toBeVisible()
    await expect(
      layer(page).getByText('New reports are refused. The reports you have stay until they expire.'),
    ).toBeVisible()
    // Turning off has no footnote and no link.
    await expect(layer(page).getByRole('link')).toHaveCount(0)
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    await layer(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(layer(page)).toHaveCount(0)
    await expect(feedbackSwitch(page, 'my-app')).toBeChecked()
    await expect(feedbackSwitch(page, 'my-app')).toBeFocused()
    expect(written(api)).toHaveLength(0)

    await feedbackSwitch(page, 'my-app').click()
    await confirm(page).click()
    await expect(toast(page, 'Feedback off for my-app.')).toBeVisible()
    await expect(feedbackSwitch(page, 'my-app')).not.toBeChecked()
    expect(written(api)).toEqual([
      { method: 'PUT', path: '/v1/dash/projects/my-app', body: { feedbackEnabled: false } },
    ])
  })

  test('the Error reports switch asks first, and the switch moves only after the server answers', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    await expect(errorSwitch(page, 'my-app')).toBeChecked()
    await expect(errorSwitch(page, 'field-app')).toHaveAccessibleName('Error reports for Field app')
    const release = api.hold('put')
    await errorSwitch(page, 'my-app').click()
    await expect(layer(page).getByRole('heading', { name: 'Turn off error reports for my-app?' })).toBeVisible()
    await expect(
      layer(page).getByText('New errors are not grouped. The groups you have stay until you clear them.'),
    ).toBeVisible()
    await expect(layer(page).getByRole('button', { name: 'Cancel' })).toBeFocused()
    expect(written(api)).toHaveLength(0)

    await confirm(page).click()
    await expect(confirm(page)).toHaveAttribute('aria-busy', 'true')
    await expect(errorSwitch(page, 'my-app')).toBeChecked()
    release()
    await expect(toast(page, 'Error reports off for my-app.')).toBeVisible()
    await expect(errorSwitch(page, 'my-app')).not.toBeChecked()
    // Feedback's switch is not touched.
    await expect(feedbackSwitch(page, 'my-app')).toBeChecked()
    expect(written(api)).toEqual([{ method: 'PUT', path: '/v1/dash/projects/my-app', body: { errorReports: false } }])

    await errorSwitch(page, 'my-app').click()
    await expect(layer(page).getByRole('heading', { name: 'Turn on error reports for my-app?' })).toBeVisible()
    await expect(
      layer(page).getByText('Devices send where errors were thrown, as numbers, with no messages or user data.'),
    ).toBeVisible()
  })

  test('a failed switch says why, keeps the dialog and the old switch, and can be tried again', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    api.fail.put = 503
    await go(page, '/settings/projects')
    await feedbackSwitch(page, 'field-app').click()
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t turn on feedback. The database is busy.')
    await expect(feedbackSwitch(page, 'field-app')).not.toBeChecked()
    await expect(confirm(page)).toContainText('Try again')
    await confirm(page).click()
    await expect(toast(page, 'Feedback on for Field app.')).toBeVisible()
    await expect(feedbackSwitch(page, 'field-app')).toBeChecked()
  })

  test('a project that has gone says so and the table is fetched again', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    api.projects = api.projects.filter((p) => p.appId !== 'field-app')
    await feedbackSwitch(page, 'field-app').click()
    await confirm(page).click()
    await expect(toast(page, 'That project no longer has a release.')).toBeVisible()
    await expect(layer(page)).toHaveCount(0)
    await expect(row(page, 'field-app')).toHaveCount(0)
  })

  test('Rename… saves a name, shows it in the table, and an unchanged name sends nothing', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    await page.locator('[data-project-actions="my-app"]:visible').click()
    await page.getByRole('menuitem', { name: 'Rename…' }).click()
    await expect(layer(page).getByRole('heading', { name: 'Rename project' })).toBeVisible()
    // The target line is the app id; the help says the app id stays.
    await expect(layer(page).locator('[data-slot="dialog-target"]')).toHaveText('my-app')
    await expect(layer(page).getByText('Shown in the console only. The app id stays my-app.')).toBeVisible()
    await expect(layer(page).getByLabel('Name')).toBeFocused()

    // Saving what is there closes the dialog and sends nothing.
    await layer(page).getByLabel('Name').fill('')
    await confirm(page).click()
    await expect(layer(page)).toHaveCount(0)
    expect(written(api)).toHaveLength(0)

    await page.locator('[data-project-actions="my-app"]:visible').click()
    await page.getByRole('menuitem', { name: 'Rename…' }).click()
    await layer(page).getByLabel('Name').fill('  Customer app ')
    await confirm(page).click()
    await expect(toast(page, 'Renamed to Customer app.')).toBeVisible()
    expect(written(api)).toEqual([{ method: 'PUT', path: '/v1/dash/projects/my-app', body: { name: 'Customer app' } }])
    await expect(row(page, 'my-app')).toContainText('Customer app')
    await expect(row(page, 'my-app')).toContainText('my-app')
  })

  test('an empty name clears the name, and the app id is shown again', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    await page.locator('[data-project-actions="field-app"]:visible').click()
    await page.getByRole('menuitem', { name: 'Rename…' }).click()
    await expect(layer(page).getByLabel('Name')).toHaveValue('Field app')
    await layer(page).getByLabel('Name').fill('')
    await confirm(page).click()
    await expect(toast(page, 'Renamed to field-app.')).toBeVisible()
    expect(written(api)).toEqual([{ method: 'PUT', path: '/v1/dash/projects/field-app', body: { name: null } }])
    await expect(row(page, 'field-app').locator('[data-slot="project-app-id"]')).toHaveCount(0)
    await expect(row(page, 'field-app')).not.toContainText('Field app')
  })

  test('a name over 60 characters is refused under the field, and nothing is sent', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    await page.locator('[data-project-actions="my-app"]:visible').click()
    await page.getByRole('menuitem', { name: 'Rename…' }).click()
    await layer(page).getByLabel('Name').fill('A'.repeat(61))
    await confirm(page).click()
    await expect(layer(page).getByText('Use 60 characters or fewer.')).toBeVisible()
    await expect(layer(page).getByLabel('Name')).toBeFocused()
    expect(written(api)).toHaveLength(0)
  })

  test('a failed rename keeps what was typed, says why, and waits for the server before it changes the table', async ({
    page,
  }) => {
    const api = await mockFeedbackSettings(page)
    api.fail.put = 503
    await go(page, '/settings/projects')
    await page.locator('[data-project-actions="my-app"]:visible').click()
    await page.getByRole('menuitem', { name: 'Rename…' }).click()
    await layer(page).getByLabel('Name').fill('Customer app')
    await confirm(page).click()
    await expect(layer(page).getByRole('alert')).toContainText('Couldn’t save the name. The database is busy.')
    await expect(layer(page).getByLabel('Name')).toHaveValue('Customer app')
    await expect(row(page, 'my-app')).not.toContainText('Customer app')

    // Held: the table keeps the old name until the server has answered.
    const release = api.hold('put')
    await confirm(page).click()
    await expect(confirm(page)).toHaveAttribute('aria-busy', 'true')
    await expect(row(page, 'my-app')).not.toContainText('Customer app')
    release()
    await expect(toast(page, 'Renamed to Customer app.')).toBeVisible()
    await expect(row(page, 'my-app')).toContainText('Customer app')
  })

  test('offline, the switch is off, with its tooltip', async ({ page, context }, info) => {
    await mockFeedbackSettings(page)
    await go(page, '/settings/projects')
    await context.setOffline(true)
    await page.evaluate(() => window.dispatchEvent(new Event('offline')))
    await expect(feedbackSwitch(page, 'my-app')).toHaveAttribute('aria-disabled', 'true')
    // The tooltip opens on hover, and a press opens nothing.
    if (!info.project.name.includes('phone')) {
      await feedbackSwitch(page, 'my-app').hover()
      await expect(page.getByRole('tooltip').first()).toContainText('You’re offline.')
    }
    await feedbackSwitch(page, 'my-app').click({ force: true })
    await expect(layer(page)).toHaveCount(0)
    await expect(feedbackSwitch(page, 'my-app')).toBeChecked()
  })
})

test.describe('Settings → Feedback, with the API mocked', () => {
  test('shows the retention and the two daily caps, with the screenshots cap in megabytes', async ({ page }) => {
    await mockFeedbackSettings(page)
    await go(page, '/settings/feedback')
    await expect(page.getByRole('heading', { name: 'Feedback', exact: true })).toBeVisible()
    await expect(page.getByLabel('Keep reports for')).toHaveValue('180')
    await expect(page.getByLabel('Reports a day')).toHaveValue('500')
    await expect(page.getByLabel('Screenshots a day')).toHaveValue('200')
    await expect(page.getByLabel('New error groups per day')).toHaveValue('2000')
    await expect(page.getByText('Older reports and their screenshots are deleted once a day.')).toBeVisible()
    await expect(
      page.getByText('For the whole deployment. Past this, new reports are refused until the next day (UTC).'),
    ).toBeVisible()
    await expect(
      page.getByText('Past this, reports with a screenshot are refused until the next day (UTC).'),
    ).toBeVisible()
    // The line above the form links to Projects.
    await page.getByRole('link', { name: 'Projects', exact: true }).last().click()
    await expect(page).toHaveURL(`${ORIGIN}/settings/projects`)
  })

  test('Save changes stays off until something changes, and sends only what changed, in bytes', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/feedback')
    const save = page.locator('[data-action="save-feedback"]')
    await expect(save).toHaveAttribute('aria-disabled', 'true')

    await page.getByLabel('Keep reports for').fill('90')
    await page.getByLabel('Screenshots a day').fill('50')
    await expect(save).not.toHaveAttribute('aria-disabled', 'true')
    await save.click()
    await expect(toast(page, 'Feedback settings saved.')).toBeVisible()
    expect(written(api)).toEqual([
      { method: 'PATCH', path: '/v1/dash/settings', body: { retentionDays: 90, feedbackDailyBytes: 52_428_800 } },
    ])
    // What the server answered is on screen, and the button is off again.
    await expect(page.getByLabel('Keep reports for')).toHaveValue('90')
    await expect(page.getByLabel('Screenshots a day')).toHaveValue('50')
    await expect(page.getByLabel('Reports a day')).toHaveValue('500')
    await expect(save).toHaveAttribute('aria-disabled', 'true')
  })

  test('a field that isn’t a whole number of 1 or more is refused on blur, and nothing is sent', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/feedback')
    const field = page.getByLabel('Reports a day')
    for (const bad of ['0', '', '1.5', '-3', 'many']) {
      await field.fill(bad)
      await field.blur()
      await expect(page.getByText('Enter a whole number, 1 or more.')).toBeVisible()
      await expect(field).toHaveAttribute('aria-invalid', 'true')
    }
    // Typing a good value takes the message away as it is typed.
    await field.fill('250')
    await expect(page.getByText('Enter a whole number, 1 or more.')).toHaveCount(0)

    // Save checks every field, and focus goes to the first wrong one. The press comes straight from the field: it
    // doesn't take focus, so no message appears under the pointer and moves the button before the click lands.
    await page.getByLabel('Keep reports for').fill('0')
    await page.locator('[data-action="save-feedback"]').click()
    await expect(page.getByText('Enter a whole number, 1 or more.')).toBeVisible()
    await expect(page.getByLabel('Keep reports for')).toBeFocused()
    expect(written(api)).toHaveLength(0)
  })

  test('the error group budget saves 0, which stops new groups, and refuses 50,001', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/feedback')
    const field = page.getByLabel('New error groups per day')
    const save = page.locator('[data-action="save-feedback"]')

    await field.fill('50001')
    await field.blur()
    await expect(page.getByText('Enter a whole number, 0 to 50,000.')).toBeVisible()
    await expect(field).toHaveAttribute('aria-invalid', 'true')
    await save.click()
    expect(written(api)).toHaveLength(0)

    for (const bad of ['-1', '1.5', '', 'many']) {
      await field.fill(bad)
      await field.blur()
      await expect(page.getByText('Enter a whole number, 0 to 50,000.')).toBeVisible()
    }

    await field.fill('50000')
    await expect(page.getByText('Enter a whole number, 0 to 50,000.')).toHaveCount(0)
    await field.fill('0')
    await save.click()
    await expect(toast(page, 'Feedback settings saved.')).toBeVisible()
    expect(written(api)).toEqual([{ method: 'PATCH', path: '/v1/dash/settings', body: { errorDaily: 0 } }])
    await expect(field).toHaveValue('0')
  })

  test('the two launch budgets save, and refuse 0 and a number past their maximum', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    await go(page, '/settings/feedback')
    const builds = page.getByLabel('New builds a day')
    const rows = page.getByLabel('New launch counts a day')
    const save = page.locator('[data-action="save-feedback"]')
    await expect(builds).toHaveValue('1000')
    await expect(rows).toHaveValue('5000')

    for (const bad of ['0', '100001', '1.5', '']) {
      await builds.fill(bad)
      await builds.blur()
      await expect(page.getByText('Enter a whole number, 1 to 100,000.')).toBeVisible()
    }
    for (const bad of ['0', '1000001', 'many']) {
      await rows.fill(bad)
      await rows.blur()
      await expect(page.getByText('Enter a whole number, 1 to 1,000,000.')).toBeVisible()
    }
    await save.click()
    expect(written(api)).toHaveLength(0)

    await builds.fill('100000')
    await rows.fill('1000000')
    await save.click()
    await expect(toast(page, 'Feedback settings saved.')).toBeVisible()
    expect(written(api)).toEqual([
      {
        method: 'PATCH',
        path: '/v1/dash/settings',
        body: { launchNewBinaries: 100_000, launchNewEmbeddedRows: 1_000_000 },
      },
    ])
    await expect(builds).toHaveValue('100000')
    await expect(rows).toHaveValue('1000000')
  })

  test('a failed save keeps what was typed, says why, and waits for the server', async ({ page }) => {
    const api = await mockFeedbackSettings(page)
    api.fail.patch = 503
    await go(page, '/settings/feedback')
    await page.getByLabel('Reports a day').fill('250')
    await page.locator('[data-action="save-feedback"]').click()
    await expect(page.getByRole('alert')).toContainText('Couldn’t save the feedback settings. The database is busy.')
    await expect(page.getByLabel('Reports a day')).toHaveValue('250')

    const release = api.hold('patch')
    await page.locator('[data-action="save-feedback"]').click()
    await expect(page.locator('[data-action="save-feedback"]')).toHaveAttribute('aria-busy', 'true')
    await expect(toast(page, 'Feedback settings saved.')).toHaveCount(0)
    release()
    await expect(toast(page, 'Feedback settings saved.')).toBeVisible()
    await expect(page.getByLabel('Reports a day')).toHaveValue('250')
  })
})

test.describe('against the real server', () => {
  test('a viewer’s Settings has neither Projects nor Feedback, and their addresses show the 403 panel', async ({
    page,
  }) => {
    for (const section of ['projects', 'feedback']) {
      await go(page, `/settings/${section}`, 'viewer')
      await expect(page.getByText('Your role can’t open this.')).toBeVisible()
      await expect(page.getByText('Owners can.')).toBeVisible()
      if ((page.viewportSize()?.width ?? 1280) >= 640) {
        const list = page.getByRole('navigation', { name: 'Settings sections' })
        await expect(list.getByRole('link', { name: 'Passkeys' })).toBeVisible()
        await expect(list.getByRole('link', { name: 'Projects' })).toHaveCount(0)
        await expect(list.getByRole('link', { name: 'Feedback' })).toHaveCount(0)
      }
    }
  })

  test('an owner’s Settings lists Projects first and Feedback after Checks, in the design’s order', async ({
    page,
  }) => {
    await go(page, '/settings/projects')
    if ((page.viewportSize()?.width ?? 1280) < 640) return
    await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link')).toHaveText([
      'Projects',
      'Members',
      'Alerts',
      'Checks',
      'Feedback',
      'Passkeys',
      'Tokens',
      'Audit',
      'Deployment',
    ])
  })

  test.describe('writes', () => {
    // What the writes changed: the project settings and the settings rows, and the audit rows after the fixture's own.
    const undo = () =>
      resetDb(`DELETE FROM project_settings WHERE app_id = 'my-app'; DELETE FROM settings WHERE key <> 'name';`)
    test.beforeEach(undo)
    test.afterAll(undo)

    test('an owner turns feedback on, renames a project and saves the limits, and the audit log has each change', async ({
      page,
    }) => {
      await go(page, '/settings/projects')
      await expect(row(page, 'other-app')).toContainText('Other App')
      await expect(row(page, 'other-app')).toContainText('other-app')
      await expect(feedbackSwitch(page, 'my-app')).not.toBeChecked()

      await feedbackSwitch(page, 'my-app').click()
      await confirm(page).click()
      await expect(toast(page, 'Feedback on for my-app.')).toBeVisible()
      await expect(feedbackSwitch(page, 'my-app')).toBeChecked()

      await page.locator('[data-project-actions="my-app"]:visible').click()
      await page.getByRole('menuitem', { name: 'Rename…' }).click()
      await layer(page).getByLabel('Name').fill('Customer app')
      await confirm(page).click()
      await expect(toast(page, 'Renamed to Customer app.')).toBeVisible()
      await expect(row(page, 'my-app')).toContainText('Customer app')

      // A reload shows what the server kept.
      await page.reload()
      await settle(page)
      await expect(feedbackSwitch(page, 'my-app')).toBeChecked()
      await expect(row(page, 'my-app')).toContainText('Customer app')

      await page.goto(`${ORIGIN}/settings/feedback`)
      await settle(page)
      await page.getByLabel('Keep reports for').fill('30')
      await page.locator('[data-action="save-feedback"]').click()
      await expect(toast(page, 'Feedback settings saved.')).toBeVisible()
      await page.reload()
      await settle(page)
      await expect(page.getByLabel('Keep reports for')).toHaveValue('30')

      await page.goto(`${ORIGIN}/settings/audit`)
      await settle(page)
      await expect(page.getByText('Turned feedback on').locator('visible=true').first()).toBeVisible()
      await expect(page.getByText('Renamed the project to Customer app').locator('visible=true').first()).toBeVisible()
      await expect(page.getByText('Changed settings').locator('visible=true').first()).toBeVisible()
    })
  })
})
