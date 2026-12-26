// @ts-check
'use strict'

/**
 * Playwright end-to-end tests for deploy/index.html.
 *
 * External dependencies are fully mocked:
 *   - Google Identity Services (GIS) script blocked via page.route() and
 *     replaced with a synchronous mock injected via addInitScript.
 *   - GitHub raw file requests intercepted via page.route().
 *   - Apps Script REST API requests intercepted via page.route().
 */

const { test, expect } = require('@playwright/test')
const path = require('path')

const PAGE_URL = `file://${path.resolve(__dirname, '..', 'index.html')}`

// ── GIS OAuth mock ────────────────────────────────────────────────────────────

/**
 * Injected into the browser before any page scripts run.
 * Replaces google.accounts.oauth2 with a synchronous stub.
 *
 * Modes (controlled via window.__authMode):
 *   'success' – immediately calls callback with a fake access_token
 *   'failure' – immediately calls callback with an error
 */
function injectGisMock() {
  window.__authMode = 'success'
  window.__clientIdUsed = null
  window.__scopeUsed = null
  window.__includeGrantedScopesUsed = null

  window.google = {
    accounts: {
      oauth2: {
        initTokenClient(config) {
          window.__clientIdUsed = config.client_id
          window.__scopeUsed = config.scope
          window.__includeGrantedScopesUsed = config.include_granted_scopes
          return {
            requestAccessToken() {
              if (window.__authMode === 'success') {
                config.callback({ access_token: 'mock-access-token-xyz' })
              } else {
                config.callback({ error: 'access_denied' })
              }
            },
          }
        },
      },
    },
  }
}

// ── Route helpers ─────────────────────────────────────────────────────────────

/** Sets up routes for a complete, successful deploy flow. */
async function mockSuccessfulDeploy(page) {
  // GitHub raw source files
  await page.route('https://raw.githubusercontent.com/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: '// @version 1.0.0\n// mock script source\nfunction main() {}',
    })
  })

  // Apps Script REST API — project creation, content upload, and content read
  await page.route('https://script.googleapis.com/**', async (route) => {
    const url = route.request().url()
    const method = route.request().method()

    if (method === 'POST' && url.endsWith('/projects')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ scriptId: 'mock-project-id-abc' }),
      })
    } else if (method === 'GET' && url.includes('/content')) {
      // Return project content for saveConfig GET request
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          files: [
            { name: 'appsscript', type: 'JSON', source: '{}' },
            { name: 'config', type: 'SERVER_JS', source: '// config' },
            {
              name: 'code',
              type: 'SERVER_JS',
              source: '// @version 1.0.0\n// code',
            },
          ],
        }),
      })
    } else if (method === 'PUT' && url.includes('/content')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      })
    } else if (method === 'GET' && url.includes('/projects/')) {
      // GET project metadata (for idempotency check)
      const scriptId = url.split('/projects/')[1].split('/')[0]
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ scriptId, title: 'Mock Project' }),
      })
    } else {
      await route.continue()
    }
  })
}

/** Clicks Sign in. */
async function signIn(page) {
  await page.locator('#btn-signin').click()
}

// ── Test suite ────────────────────────────────────────────────────────────────

test.describe('deploy index.html', () => {
  test.beforeEach(async ({ page }) => {
    // Block the real GIS script so it cannot overwrite our mock
    await page.route('https://accounts.google.com/**', (route) => route.abort())
    // Block Google Analytics network requests during offline Playwright runs
    await page.route('https://www.googletagmanager.com/**', (route) =>
      route.abort()
    )
    await page.route('https://*.google-analytics.com/**', (route) =>
      route.abort()
    )

    // Mock Google APIs (Calendar + userinfo + Drive)
    await page.route('https://www.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('calendarList')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [
              { id: 'primary@gmail.com', summary: 'Primary', primary: true },
              { id: 'work@group.calendar', summary: 'Work' },
              { id: 'family@group.calendar', summary: 'Family' },
            ],
          }),
        })
      } else if (url.includes('userinfo')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ email: 'testuser@gmail.com' }),
        })
      } else if (url.includes('drive/v3/files')) {
        // Default: no existing projects found
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        })
      } else {
        await route.continue()
      }
    })

    // Mock Gmail API (separate domain)
    await page.route('https://gmail.googleapis.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          labels: [
            { name: 'receipts', type: 'user' },
            { name: 'receipts-archived', type: 'user' },
            { name: 'invoices', type: 'user' },
            { name: 'INBOX', type: 'system' },
          ],
        }),
      })
    })

    // Inject the synchronous GIS mock before page scripts run
    await page.addInitScript(injectGisMock)

    await page.goto(PAGE_URL)
  })

  // ── Page structure ──────────────────────────────────────────────────────────

  test('has correct page title', async ({ page }) => {
    await expect(page).toHaveTitle('Deploy OrganizerBot')
  })

  test('renders heading and subtitle', async ({ page }) => {
    await expect(page.locator('h1')).toContainText('Deploy OrganizerBot')
    await expect(page.locator('header p')).toContainText('Deploy a script')
  })

  test('Step 2 is hidden before sign-in', async ({ page }) => {
    await expect(page.locator('#step2-card')).toBeHidden()
  })

  test('Step 2 appears after sign-in', async ({ page }) => {
    await signIn(page)
    await expect(page.locator('#step2-card')).toBeVisible()
  })

  test('renders step badges including hidden steps', async ({ page }) => {
    const badges = page.locator('.step-badge')
    // All 3 badges exist in the DOM
    await expect(badges).toHaveCount(3)
    await expect(badges.nth(0)).toHaveText('1')
    await expect(badges.nth(1)).toHaveText('2')
    await expect(badges.nth(2)).toHaveText('3')
    // Only Steps 1 and 2 are visible; Step 3 badge is inside hidden card
    await expect(page.locator('#step3-card')).toBeHidden()
  })

  test('footer names OrganizerBot and links homepage, privacy policy, repo, and support email', async ({
    page,
  }) => {
    const footer = page.locator('footer.site-footer')
    await expect(footer).toBeVisible()
    await expect(footer).toContainText('OrganizerBot')
    await expect(footer).not.toContainText('CombSmith Script Deployer')
    await expect(
      footer.locator('a[href="https://combsmith.com/organizerbot/"]')
    ).toBeVisible()
    await expect(
      footer.locator('a[href="https://combsmith.com/organizerbot/privacy"]')
    ).toBeVisible()
    await expect(
      footer.locator('a[href="https://github.com/combsmith/organizerbot"]')
    ).toBeVisible()
    await expect(
      footer.locator('a[href="mailto:support@combsmith.com"]')
    ).toBeVisible()
    expect(await page.evaluate(() => GITHUB_RAW_BASE)).toBe(
      'https://raw.githubusercontent.com/combsmith/organizerbot/main/src'
    )
  })

  test('footer stays visible after sign-in', async ({ page }) => {
    await signIn(page)
    await expect(page.locator('footer.site-footer')).toBeVisible()
  })

  test('renders sign-in button', async ({ page }) => {
    await expect(page.locator('#btn-signin')).toBeVisible()
    await expect(page.locator('#btn-signin')).toContainText(
      'Sign in with Google'
    )
  })

  // ── Step 3 hidden on load ─────────────────────────────────────────────────

  test('Step 3 card is hidden on page load', async ({ page }) => {
    await expect(page.locator('#step3-card')).toBeHidden()
    // Verify it uses display:none
    const display = await page
      .locator('#step3-card')
      .evaluate((el) => el.style.display)
    expect(display).toBe('none')
  })

  test('Step 3 appears after sign-in when projects exist in Google Drive', async ({
    page,
  }) => {
    // Override the default Drive API mock to return existing projects
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'drive-gmail-123',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
              {
                id: 'drive-sheets-456',
                name: 'Petry-Projects \u2013 Calendar to Sheets',
              },
              {
                id: 'drive-briefing-789',
                name: 'Petry-Projects \u2013 Calendar to Briefing Doc',
              },
            ],
          }),
        })
      }
    )

    await signIn(page)
    // Wait for loadExistingDeployments (Drive API) to complete
    await expect(page.locator('#step3-card')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('#btn-configure-drive-gmail-123')).toBeVisible()
    await expect(page.locator('#btn-configure-drive-sheets-456')).toBeVisible()
    await expect(
      page.locator('#btn-configure-drive-briefing-789')
    ).toBeVisible()
    // Step 2 should show 3 "Deployed" badges
    await expect(page.locator('.deploy-badge')).toHaveCount(3)
  })

  test('Step 3 stays hidden after sign-in when no projects in Drive', async ({
    page,
  }) => {
    // Default mock returns empty files array; wait for the Drive lookup to
    // actually complete rather than sleeping for a fixed interval.
    const driveLookup = page.waitForResponse(
      (resp) => resp.url().includes('drive/v3/files') && resp.ok()
    )
    await signIn(page)
    await driveLookup
    await expect(page.locator('body')).toHaveAttribute(
      'data-deployments-loaded',
      'true'
    )
    await expect(page.locator('#step3-card')).toBeHidden()
  })

  test('shows Update available badge when deployed version is outdated', async ({
    page,
  }) => {
    // Drive returns a project; content has old version
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'old-version-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 0.9.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'old-version-id' }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    // Wait for version check to complete
    await expect(
      page.locator('.deploy-badge:has-text("Update available")')
    ).toBeVisible({ timeout: 10000 })
    // Update button should be visible in Step 3 card
    await expect(page.locator('#btn-update-old-version-id')).toBeVisible()
  })

  test('shows Deployed badge when version is current', async ({ page }) => {
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'current-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 1.0.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'current-id' }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await expect(
      page.locator('.deploy-badge:has-text("Deployed")')
    ).toBeVisible({ timeout: 10000 })
    // Update button should be hidden
    await expect(page.locator('#btn-update-current-id')).toBeHidden()
  })

  // ── Step 2 structure ──────────────────────────────────────────────────────

  test('Step 2 deploy button is inside the Step 2 card', async ({ page }) => {
    await signIn(page)
    const step2Card = page.locator('#step2-card')
    await expect(step2Card.locator('#btn-deploy')).toBeVisible()
    await expect(step2Card.locator('h2')).toContainText('Choose scripts')
  })

  // ── renderScriptList ────────────────────────────────────────────────────────

  test('script list is populated after sign-in', async ({ page }) => {
    await signIn(page)
    const checkboxes = page.locator('#script-list input[type="checkbox"]')
    await expect(checkboxes).toHaveCount(3)
  })

  test('script list shows Gmail to Drive By Labels option', async ({
    page,
  }) => {
    await signIn(page)
    await expect(
      page.locator('#script-list input[value="gmail-to-drive-by-labels"]')
    ).toBeVisible()
    await expect(page.locator('#script-list')).toContainText(
      'Gmail to Drive By Labels'
    )
  })

  test('script list shows Calendar to Sheets option', async ({ page }) => {
    await signIn(page)
    await expect(
      page.locator('#script-list input[value="calendar-to-sheets"]')
    ).toBeVisible()
    await expect(page.locator('#script-list')).toContainText(
      'Calendar to Sheets'
    )
  })

  // ── setDeployEnabled ────────────────────────────────────────────────────────

  test('deploy button is disabled on load', async ({ page }) => {
    await expect(page.locator('#btn-deploy')).toBeDisabled()
  })

  test('deploy button remains disabled after sign-in without script selection', async ({
    page,
  }) => {
    await signIn(page)
    await expect(page.locator('#btn-deploy')).toBeDisabled()
  })

  test('deploy button enables after sign-in with script selected', async ({
    page,
  }) => {
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
  })

  // ── handleSignIn ────────────────────────────────────────────────────────────

  test('requests drive.file instead of the restricted drive.readonly scope', async ({
    page,
  }) => {
    await signIn(page)
    const scope = await page.evaluate(() => window.__scopeUsed)
    const scopes = scope.split(/\s+/)
    expect(scopes).toContain('https://www.googleapis.com/auth/drive.file')
    expect(scopes).not.toContain(
      'https://www.googleapis.com/auth/drive.readonly'
    )
    const includeGranted = await page.evaluate(
      () => window.__includeGrantedScopesUsed
    )
    expect(includeGranted).toBe(false)
  })

  test('detects a deployment stored in localStorage when Drive returns none', async ({
    page,
  }) => {
    // Under drive.file, Drive search may not see projects created elsewhere,
    // so the page falls back to IDs it recorded and verifies them via the
    // Apps Script API.
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels':
            'stored-script-id',
        })
      )
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/projects/stored-script-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 1.0.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/stored-script-id')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'stored-script-id' }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await expect(page.locator('#step3-card')).toBeVisible()
    await expect(page.locator('#btn-configure-stored-script-id')).toBeVisible()
  })

  test('ignores a stored deployment that no longer exists', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels':
            'gone-script-id',
        })
      )
    })
    const lookup = page.waitForResponse((resp) =>
      resp.url().includes('/projects/gone-script-id')
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Not found' } }),
      })
    })

    await signIn(page)
    await lookup
    await expect(page.locator('body')).toHaveAttribute(
      'data-deployments-loaded',
      'true'
    )
    await expect(page.locator('#step3-card')).toBeHidden()
    // localStorage is shared across accounts and concurrent redeploys, so a 404
    // must not erase the stored entry.
    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('gas_copilot_deployed') || '{}')
    )
    expect(
      stored[
        'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels'
      ]
    ).toBe('gone-script-id')
  })

  test('recovers a stored deployment when Drive listing request rejects', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels':
            'recovered-after-drive-err',
        })
      )
    })
    await page.route(
      'https://www.googleapis.com/drive/v3/**',
      async (route) => {
        await route.abort('failed')
      }
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      if (
        route
          .request()
          .url()
          .includes('/projects/recovered-after-drive-err/content')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 1.0.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await expect(page.locator('#step3-card')).toBeVisible()
    await expect(
      page.locator('#btn-configure-recovered-after-drive-err')
    ).toBeVisible()
  })

  test('link existing project does not overwrite an ID stored during verification', async ({
    page,
  }) => {
    const key =
      'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels'
    let verificationRequestSeen = false
    await page.route('https://script.googleapis.com/**', async (route) => {
      // Simulate a concurrent deploy storing a replacement ID mid-verification,
      // only on the first verification request for the linked project
      if (
        route.request().url().includes('/projects/stale-linked-id/content') &&
        !verificationRequestSeen
      ) {
        verificationRequestSeen = true
        await page.evaluate((k) => {
          localStorage.setItem(
            'gas_copilot_deployed',
            JSON.stringify({ [k]: 'replacement-id' })
          )
        }, key)
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          files: [
            {
              name: 'code',
              type: 'SERVER_JS',
              source:
                '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
            },
          ],
        }),
      })
    })

    await signIn(page)
    await page.evaluate(() => {
      document.getElementById('recover-catalog-id').value =
        'gmail-to-drive-by-labels'
      document.getElementById('recover-script-id').value = 'stale-linked-id'
    })
    await page.evaluate(() => window.linkExistingProject())

    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('gas_copilot_deployed') || '{}')
    )
    expect(stored[key]).toBe('replacement-id')
  })

  test('link existing project refuses a project of a different script type', async ({
    page,
  }) => {
    await page.route('https://script.googleapis.com/**', async (route) => {
      if (route.request().url().includes('/projects/wrong-type-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: 'function generateWeeklyBriefing() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })
    await signIn(page)
    await page.evaluate(() => {
      document.getElementById('recover-catalog-id').value =
        'gmail-to-drive-by-labels'
      document.getElementById('recover-script-id').value =
        'https://script.google.com/home/projects/wrong-type-id/edit'
    })
    await page.evaluate(() => window.linkExistingProject())
    await expect(page.locator('.status-error')).toContainText(
      'Calendar to Briefing Doc'
    )
    const stored = await page.evaluate(() =>
      localStorage.getItem('gas_copilot_deployed')
    )
    expect(stored || '{}').not.toContain('wrong-type-id')
  })

  test('ignores a stored deployment whose content has no code file', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels':
            'empty-project-id',
        })
      )
    })
    const lookup = page.waitForResponse((resp) =>
      resp.url().includes('/projects/empty-project-id/content')
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      if (
        route.request().url().includes('/projects/empty-project-id/content')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [{ name: 'appsscript', type: 'JSON', source: '{}' }],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await lookup
    await expect(page.locator('body')).toHaveAttribute(
      'data-deployments-loaded',
      'true'
    )
    await expect(page.locator('#step3-card')).toBeHidden()
  })

  test('handleSignIn uses the hardcoded OrganizerBot client ID', async ({
    page,
  }) => {
    await signIn(page)
    const clientId = await page.evaluate(() => window.__clientIdUsed)
    expect(clientId).toBe(
      '474503461026-2skhlcvo0ab9du61eer131vqdhis344e.apps.googleusercontent.com'
    )
  })

  test('successful sign-in shows signed-in indicator in auth-status span', async ({
    page,
  }) => {
    await signIn(page)
    await expect(page.locator('#auth-status')).toContainText('Signed in')
  })

  test('successful sign-in updates sign-in button text', async ({ page }) => {
    await signIn(page)
    await expect(page.locator('#btn-signin')).toContainText('Signed in')
  })

  test('handleSignIn with OAuth error shows error status', async ({ page }) => {
    await page.evaluate(() => {
      window.__authMode = 'failure'
    })
    await signIn(page)
    await expect(page.locator('.status-error')).toContainText('Sign-in failed')
    await expect(page.locator('.status-error')).toContainText('access_denied')
  })

  // ── handleDeploy – guard paths ──────────────────────────────────────────────

  test('handleDeploy shows error when called without an access token', async ({
    page,
  }) => {
    // Force-show Step 2 and enable button without signing in
    await page.evaluate(() => {
      document.getElementById('step2-card').style.display = ''
      document.getElementById('btn-deploy').disabled = false
    })
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.evaluate(() => window.handleDeploy())
    await expect(page.locator('.status-error')).toContainText('sign in first')
  })

  // ── handleDeploy – success flow ─────────────────────────────────────────────

  test('handleDeploy success shows status-ok after deploy', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()

    await expect(page.locator('.status-ok')).toBeVisible()
  })

  test('handleDeploy success shows the script name in the message', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-ok')).toContainText(
      'Gmail to Drive By Labels'
    )
  })

  test('handleDeploy success shows link to the new Apps Script project in Step 3', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()

    await expect(page.locator('.status-ok')).toBeVisible()
    // Result link appears in Step 3 card
    const step3Link = page.locator('#step3-card .result-link')
    await expect(step3Link).toHaveAttribute(
      'href',
      'https://script.google.com/d/mock-project-id-abc/edit'
    )
    await expect(step3Link).toHaveAttribute('target', '_blank')
  })

  test('Step 3 appears after successful deploy with Configure buttons', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    await expect(page.locator('#step3-card')).toBeVisible()
    await expect(
      page.locator('#btn-configure-mock-project-id-abc')
    ).toBeVisible()
  })

  test('Step 3 shows a card for each deployed script', async ({ page }) => {
    let projectIdCounter = 0
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        projectIdCounter++
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: `project-${projectIdCounter}` }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    // Two configure buttons — one per deployed script
    await expect(page.locator('#btn-configure-project-1')).toBeVisible()
    await expect(page.locator('#btn-configure-project-2')).toBeVisible()
  })

  test('Configure button toggles config form visibility', async ({ page }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    const configForm = page.locator('#config-form-mock-project-id-abc')
    // Config form is hidden initially
    await expect(configForm).toBeHidden()

    // Click Configure to expand
    await page.locator('#btn-configure-mock-project-id-abc').click()
    await expect(configForm).toBeVisible()

    // Click again to collapse
    await page.locator('#btn-configure-mock-project-id-abc').click()
    await expect(configForm).toBeHidden()
  })

  test('gmail-to-drive config form renders all fields and saves', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')
    await page.locator('#btn-configure-mock-project-id-abc').click()

    const form = page.locator('#config-form-mock-project-id-abc')
    // Labels are dropdowns (populated from Gmail API mock)
    await expect(form.locator('[data-key="triggerLabel"]')).toBeVisible()
    await expect(form.locator('[data-key="processedLabel"]')).toBeVisible()
    await expect(form.locator('[data-key="docId"]')).toBeVisible()
    await expect(form.locator('[data-key="folderId"]')).toBeVisible()

    await form.locator('[data-key="triggerLabel"]').selectOption('receipts')
    await form
      .locator('[data-key="processedLabel"]')
      .selectOption('receipts-archived')
    await form.locator('[data-key="docId"]').fill('doc-abc')
    await form.locator('[data-key="folderId"]').fill('folder-xyz')
    await form.locator('.btn-primary').click()
    await expect(form.locator('.btn-primary')).toContainText('Saved')
  })

  test('calendar-to-sheets config form renders all fields and saves', async ({
    page,
  }) => {
    let projectIdCounter = 0
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        projectIdCounter++
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: `sheets-proj-${projectIdCounter}` }),
        })
      } else if (method === 'GET' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [{ name: 'config', type: 'SERVER_JS', source: '// config' }],
          }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({ status: 200, body: '{}' })
      } else if (method === 'GET' && url.includes('/projects/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'sheets-proj-1' }),
        })
      } else {
        await route.continue()
      }
    })
    await signIn(page)
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    const configBtn = page.locator('[id^="btn-configure-sheets"]')
    await configBtn.click()

    const form = page.locator('[id^="config-form-sheets"]')
    await expect(form.locator('[data-key="calendarId"]')).toBeVisible()
    await expect(form.locator('input[data-key="spreadsheetId"]')).toBeVisible()
    await expect(form.locator('input[data-key="sheetName"]')).toBeVisible()

    await form.locator('input[data-key="spreadsheetId"]').fill('ss-123')
    await form.locator('.btn-primary').click()
    await expect(form.locator('.btn-primary')).toContainText('Saved')
  })

  test('calendar-to-briefing-doc config form renders all fields and saves', async ({
    page,
  }) => {
    let projectIdCounter = 0
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        projectIdCounter++
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            scriptId: `briefing-proj-${projectIdCounter}`,
          }),
        })
      } else if (method === 'GET' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [{ name: 'config', type: 'SERVER_JS', source: '// config' }],
          }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({ status: 200, body: '{}' })
      } else if (method === 'GET' && url.includes('/projects/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'briefing-proj-1' }),
        })
      } else {
        await route.continue()
      }
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="calendar-to-briefing-doc"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    const configBtn = page.locator('[id^="btn-configure-briefing"]')
    await configBtn.click()

    const form = page.locator('[id^="config-form-briefing"]')
    await expect(form.locator('[data-key="email"]')).toBeVisible()
    await expect(form.locator('[data-key="subject"]')).toBeVisible()
    await expect(form.locator('[data-key="frequency"]')).toBeVisible()
    await expect(form.locator('[data-key="lookaheadDays"]')).toBeVisible()

    await form.locator('[data-key="email"]').fill('user@test.com')
    await form.locator('.btn-primary').click()
    await expect(form.locator('.btn-primary')).toContainText('Saved')
  })

  test('handleDeploy renders a per-script card with Deployed successfully', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')
    // Status area shows "Deployed successfully" per project
    await expect(page.locator('.status-ok')).toContainText(
      'Deployed successfully'
    )
  })

  test('deploy button resets to "Deploy to my account" after successful deploy', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')
    await expect(page.locator('#btn-deploy')).toHaveText('Deploy to my account')
  })

  test('deploy button shows "Re-deploy" when a deployed script is re-checked', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')
    // Script list re-rendered with "Deployed" badge; re-check the script
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await expect(page.locator('#btn-deploy')).toHaveText(
      'Re-deploy to my account'
    )
  })

  // ── fetchScriptFiles – URL construction ─────────────────────────────────────

  test('fetchScriptFiles fetches code.gs and config.gs from the correct GitHub URL', async ({
    page,
  }) => {
    const capturedUrls = []
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      capturedUrls.push(route.request().url())
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (route.request().method() === 'POST' && url.endsWith('/projects')) {
        await route.fulfill({
          status: 200,
          body: JSON.stringify({ scriptId: 'id' }),
        })
      } else if (url.includes('/content')) {
        await route.fulfill({ status: 200, body: '{}' })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    expect(
      capturedUrls.some((u) => u.includes('gmail-to-drive-by-labels/code.gs'))
    ).toBe(true)
    expect(
      capturedUrls.some((u) => u.includes('gmail-to-drive-by-labels/config.gs'))
    ).toBe(true)
  })

  test('handleDeploy includes appsscript manifest in content upload', async ({
    page,
  }) => {
    let uploadBody = null
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        await route.fulfill({
          status: 200,
          body: JSON.stringify({ scriptId: 'id' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        uploadBody = JSON.parse(route.request().postData())
        await route.fulfill({ status: 200, body: '{}' })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    expect(uploadBody).not.toBeNull()
    const manifest = uploadBody.files.find((f) => f.name === 'appsscript')
    expect(manifest).toBeDefined()
    expect(manifest.type).toBe('JSON')
    const parsed = JSON.parse(manifest.source)
    expect(parsed).toHaveProperty('runtimeVersion', 'V8')
    expect(parsed).toHaveProperty('executionApi', { access: 'MYSELF' })
    expect(parsed).not.toHaveProperty('oauthScopes')
  })

  test('handleDeploy includes setup.gs with hourly trigger in content upload', async ({
    page,
  }) => {
    let uploadBody = null
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        await route.fulfill({
          status: 200,
          body: JSON.stringify({ scriptId: 'id' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        uploadBody = JSON.parse(route.request().postData())
        await route.fulfill({ status: 200, body: '{}' })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    expect(uploadBody).not.toBeNull()
    const setupFile = uploadBody.files.find((f) => f.name === 'setup')
    expect(setupFile).toBeDefined()
    expect(setupFile.type).toBe('SERVER_JS')
    expect(setupFile.source).toContain('storeEmailsAndAttachments')
    expect(setupFile.source).toContain('ScriptApp.newTrigger')
    expect(setupFile.source).toContain('everyHours(1)')
  })

  test('handleDeploy includes correct trigger function for calendar-to-sheets', async ({
    page,
  }) => {
    let uploadBody = null
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        await route.fulfill({
          status: 200,
          body: JSON.stringify({ scriptId: 'id' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        uploadBody = JSON.parse(route.request().postData())
        await route.fulfill({ status: 200, body: '{}' })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    const setupFile = uploadBody.files.find((f) => f.name === 'setup')
    expect(setupFile).toBeDefined()
    expect(setupFile.type).toBe('SERVER_JS')
    expect(setupFile.source).toContain('syncAllCalendarsToSheetsGAS')
    expect(setupFile.source).toContain('ScriptApp.newTrigger')
    expect(setupFile.source).toContain('everyHours(1)')
  })

  test('handleDeploy success shows configure instructions in status', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-ok')).toContainText(
      'configure each script'
    )
  })

  test('handleDeploy reuses stored project on redeploy without creating a new one', async ({
    page,
  }) => {
    // Pre-seed localStorage with an existing deployment
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects – Gmail to Drive By Labels':
            'existing-script-id',
        })
      )
    })

    let projectCreated = false
    let verifiedExisting = false

    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (
        method === 'GET' &&
        url.includes('/projects/existing-script-id/content')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else if (
        method === 'GET' &&
        url.includes('/projects/existing-script-id')
      ) {
        verifiedExisting = true
        await route.fulfill({
          status: 200,
          body: JSON.stringify({
            scriptId: 'existing-script-id',
            title: 'Petry-Projects – Gmail to Drive By Labels',
          }),
        })
      } else if (method === 'POST' && url.endsWith('/projects')) {
        projectCreated = true
        await route.fulfill({
          status: 200,
          body: JSON.stringify({ scriptId: 'new-id' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({ status: 200, body: '{}' })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    expect(verifiedExisting).toBe(true)
    expect(projectCreated).toBe(false)
    await expect(page.locator('#step3-card .result-link')).toHaveAttribute(
      'href',
      'https://script.google.com/d/existing-script-id/edit'
    )
  })

  test('handleDeploy creates new project if stored project was deleted', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects – Gmail to Drive By Labels':
            'deleted-script-id',
        })
      )
    })

    let projectCreated = false

    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'GET' && url.includes('/projects/deleted-script-id')) {
        // Simulate project not found
        await route.fulfill({
          status: 404,
          body: JSON.stringify({ error: { message: 'Not found' } }),
        })
      } else if (method === 'POST' && url.endsWith('/projects')) {
        projectCreated = true
        await route.fulfill({
          status: 200,
          body: JSON.stringify({ scriptId: 'new-fallback-id' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({ status: 200, body: '{}' })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    expect(projectCreated).toBe(true)
    await expect(page.locator('#step3-card .result-link')).toHaveAttribute(
      'href',
      'https://script.google.com/d/new-fallback-id/edit'
    )
  })

  // ── handleDeploy – failure flows ────────────────────────────────────────────

  test('handleDeploy shows error when GitHub source file fetch fails', async ({
    page,
  }) => {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 404, body: 'Not Found' })
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-error')).toContainText(
      'Deployment failed'
    )
  })

  test('handleDeploy shows error when project creation fails with API error message', async ({
    page,
  }) => {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { message: 'The caller does not have permission' },
        }),
      })
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-error')).toContainText(
      'The caller does not have permission'
    )
    // Copyable error detail block is shown
    await expect(
      page.locator('.status-error details .error-detail')
    ).toContainText('The caller does not have permission')
    await expect(page.locator('.status-error .copy-btn')).toBeAttached()
  })

  test('handleDeploy shows enable-API link when Apps Script API is not enabled', async ({
    page,
  }) => {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            message:
              'User has not enabled the Apps Script API. Enable it by visiting https://script.google.com/home/usersettings then retry.',
          },
        }),
      })
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-error')).toContainText('Apps Script API')
    await expect(
      page.locator(
        '.status-error a[href="https://script.google.com/home/usersettings"]'
      )
    ).toBeVisible()
  })

  test('apiFetch shows HTTP status code when error body is not valid JSON', async ({
    page,
  }) => {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'text/plain',
        body: 'Internal Server Error',
      })
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-error')).toContainText('HTTP 500')
  })

  test('handleDeploy shows error when content upload fails', async ({
    page,
  }) => {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        await route.fulfill({
          status: 200,
          body: JSON.stringify({ scriptId: 'new-id' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { message: 'Invalid content payload' },
          }),
        })
      } else {
        await route.continue()
      }
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-error')).toContainText(
      'Invalid content payload'
    )
  })

  test('deploy button resets to "Deploy to my account" after failed deploy', async ({
    page,
  }) => {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 404, body: 'Not Found' })
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-error')
    await expect(page.locator('#btn-deploy')).toHaveText('Deploy to my account')
  })

  // ── escapeHtml ──────────────────────────────────────────────────────────────

  test('escapeHtml escapes HTML entities in error messages', async ({
    page,
  }) => {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { message: '<b>Quota</b> exceeded & "limit"' },
        }),
      })
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-error')

    // textContent shows the decoded literal characters
    const text = await page.locator('#status-msg').textContent()
    expect(text).toContain('<b>Quota</b> exceeded & "limit"')

    // innerHTML must use HTML entities — no injected raw tags
    const html = await page.locator('#status-msg').innerHTML()
    expect(html).toContain('&lt;b&gt;')
    expect(html).not.toContain('<b>Quota</b>')
  })

  test('Copy error copies the stack trace verbatim and never parses it as HTML (#595)', async ({
    page,
  }) => {
    const stack =
      'Error: bad <tag> at foo (<anonymous>)\n' +
      '    at List<T>.get (<anonymous>)\n' +
      '<script>window.__pwned=1</script>' +
      '<img src=x onerror="window.__pwned=1">'

    // Stub the clipboard so the test can read what was written.
    await page.evaluate(() => {
      window.__copied = []
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: (text) => {
            window.__copied.push(text)
            return Promise.resolve()
          },
        },
      })
    })

    await page.evaluate((errStack) => {
      const err = new Error('bad <tag>')
      err.stack = errStack
      showStatus('error', buildDeployErrorHtml(err))
    }, stack)

    await page.locator('.status-error details summary').click()
    await page.locator('.status-error .copy-btn').click()
    await expect.poll(() => page.evaluate(() => window.__copied.length)).toBe(1)

    expect(await page.evaluate(() => window.__copied[0])).toBe(stack)

    // Control: a detached <img> with this payload does fire onerror here, so a
    // re-parse would have set __pwned before __control is set.
    await page.evaluate(() => {
      const d = document.createElement('div')
      d.innerHTML = '<img src=x onerror="window.__control=1">'
    })
    await page.waitForFunction(() => window.__control === 1)
    expect(await page.evaluate(() => window.__pwned)).toBeUndefined()
  })

  // ── showStatus type classes ─────────────────────────────────────────────────

  test('error sign-in response shows status-error class', async ({ page }) => {
    await page.evaluate(() => {
      window.__authMode = 'failure'
    })
    await page.locator('#btn-signin').click()
    await expect(page.locator('#status-msg.status-error')).toBeVisible()
  })

  test('status-info banner meets WCAG AA contrast (>= 4.5:1)', async ({
    page,
  }) => {
    const contrast = await page.evaluate(() => {
      const el = document.createElement('div')
      el.className = 'status-msg status-info'
      el.textContent = 'sample'
      document.body.appendChild(el)
      const cs = getComputedStyle(el)
      const fg = cs.color
      const bg = cs.backgroundColor
      el.remove()

      const channels = (s) =>
        ((s || '').match(/\d+(\.\d+)?/g) || []).map(Number)
      const luminance = ([r, g, b]) => {
        const lin = [r, g, b].map((v) => {
          v /= 255
          return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
        })
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
      }
      const l1 = luminance(channels(fg))
      const l2 = luminance(channels(bg))
      const lighter = Math.max(l1, l2)
      const darker = Math.min(l1, l2)
      return (lighter + 0.05) / (darker + 0.05)
    })
    expect(contrast).toBeGreaterThanOrEqual(4.5)
  })

  test('successful deploy shows status-ok class', async ({ page }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('#status-msg.status-ok')).toBeVisible()
  })

  test('status area is hidden on load', async ({ page }) => {
    await expect(page.locator('#status-area')).toBeHidden()
  })

  test('status area becomes visible after an action', async ({ page }) => {
    await page.evaluate(() => {
      window.__authMode = 'failure'
    })
    await page.locator('#btn-signin').click()
    await expect(page.locator('#status-area')).toBeVisible()
  })

  // ── Multi-select (checkboxes) ───────────────────────────────────────────────

  test('script list uses checkboxes not radio buttons', async ({ page }) => {
    await expect(
      page.locator('#script-list input[type="checkbox"]')
    ).toHaveCount(3)
    await expect(page.locator('#script-list input[type="radio"]')).toHaveCount(
      0
    )
  })

  test('deploy button enables after sign-in with multiple scripts checked', async ({
    page,
  }) => {
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
  })

  test('deploy button re-disables when all scripts are unchecked', async ({
    page,
  }) => {
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
    // Uncheck the only selected script
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await expect(page.locator('#btn-deploy')).toBeDisabled()
  })

  test('deploy button stays enabled when one of two checked scripts is unchecked', async ({
    page,
  }) => {
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
    // Uncheck one — should remain enabled because one is still checked
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
  })

  test('deploying multiple scripts creates a project for each', async ({
    page,
  }) => {
    let createProjectCallCount = 0
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        createProjectCallCount++
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            scriptId: `mock-id-${createProjectCallCount}`,
          }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    // Two POST /projects calls — one per script
    expect(createProjectCallCount).toBe(2)
  })

  test('deploying multiple scripts shows a result link for each in Step 3', async ({
    page,
  }) => {
    let projectIdCounter = 0
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        projectIdCounter++
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: `project-${projectIdCounter}` }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    // Links in Step 3 cards
    const step3Links = page.locator('#step3-card .result-link')
    await expect(step3Links).toHaveCount(2)
    await expect(step3Links.nth(0)).toHaveAttribute(
      'href',
      'https://script.google.com/d/project-1/edit'
    )
    await expect(step3Links.nth(1)).toHaveAttribute(
      'href',
      'https://script.google.com/d/project-2/edit'
    )
  })

  test('multi-script deploy uses OrganizerBot prefix for each project title', async ({
    page,
  }) => {
    const capturedTitles = []
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        const body = JSON.parse(route.request().postData() || '{}')
        capturedTitles.push(body.title)
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'x' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#script-list input[value="calendar-to-sheets"]').click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    expect(capturedTitles).toContain('OrganizerBot – Gmail to Drive By Labels')
    expect(capturedTitles).toContain('OrganizerBot – Calendar to Sheets')
  })

  // ── Step 3 – Post-deploy configuration ──────────────────────────────────────

  test('confirmSetupDone replaces setup section with trigger activated message', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    // Click Configure to expand the form
    await page.locator('#btn-configure-mock-project-id-abc').click()

    // Click Save Configuration
    await page.locator('#config-form-mock-project-id-abc .btn-primary').click()

    // Wait for setup section to become visible
    await expect(
      page.locator('#setup-section-mock-project-id-abc')
    ).toBeVisible()

    // Click the "Done — I ran setup()" button
    await page
      .locator('#setup-section-mock-project-id-abc button:has-text("Done")')
      .click()

    // Verify it now shows "Trigger previously activated"
    await expect(
      page.locator('#setup-section-mock-project-id-abc')
    ).toContainText('Trigger previously activated')
  })

  test('handleDeploy shows trigger already activated when setup previously confirmed', async ({
    page,
  }) => {
    // Pre-seed setup confirmation in localStorage so the CTA is skipped
    await mockSuccessfulDeploy(page)
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_setup_done',
        JSON.stringify({ 'mock-project-id-abc': true })
      )
    })
    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    // Click Configure to open form, then Save to trigger showSetupCta
    await page.locator('#btn-configure-mock-project-id-abc').click()
    await page.locator('#config-form-mock-project-id-abc .btn-primary').click()

    // Since setup was already confirmed, it should show "previously activated"
    await expect(
      page.locator('#setup-section-mock-project-id-abc')
    ).toContainText('Trigger previously activated')
  })

  test('single-script deploy uses OrganizerBot prefix for project title', async ({
    page,
  }) => {
    let capturedTitle = null
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({ status: 200, body: '// code' })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        const body = JSON.parse(route.request().postData() || '{}')
        capturedTitle = body.title
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'x' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await page.waitForSelector('.status-ok')

    expect(capturedTitle).toBe('OrganizerBot – Gmail to Drive By Labels')
  })

  test('briefing doc deploy success shows deployed status', async ({
    page,
  }) => {
    await mockSuccessfulDeploy(page)
    await signIn(page)
    await page
      .locator('#script-list input[value="calendar-to-briefing-doc"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-ok')).toContainText('deployed')
  })

  // ── Background Drive/version lookup concurrency (#678) ────────────────────

  test('preserves checked scripts and keeps deploy button enabled when Drive lookup resolves after selection (#678)', async ({
    page,
  }) => {
    let resolveDriveLookup = () => {}
    const driveGate = new Promise((resolve) => {
      resolveDriveLookup = resolve
    })
    let notifyDriveRequestStarted = () => {}
    const driveRequestStarted = new Promise((resolve) => {
      notifyDriveRequestStarted = resolve
    })

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        notifyDriveRequestStarted()
        await driveGate
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'existing-gmail-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )

    await mockSuccessfulDeploy(page)
    await signIn(page)
    await driveRequestStarted

    const briefingCheckbox = page.locator(
      '#script-list input[value="calendar-to-briefing-doc"]'
    )
    await briefingCheckbox.click()
    await expect(briefingCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()

    resolveDriveLookup()
    // Observable effect of the Drive-triggered re-render
    await expect(page.locator('.deploy-badge').first()).toBeVisible()

    await expect(briefingCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-ok')).toContainText('deployed')
  })

  test('updates deploy button label without clearing selection when Drive and version checks finish asynchronously (#678)', async ({
    page,
  }) => {
    let resolveDriveLookup = () => {}
    const driveGate = new Promise((resolve) => {
      resolveDriveLookup = resolve
    })
    let notifyDriveRequestStarted = () => {}
    const driveRequestStarted = new Promise((resolve) => {
      notifyDriveRequestStarted = resolve
    })

    let resolveVersionLookup = () => {}
    const versionGate = new Promise((resolve) => {
      resolveVersionLookup = resolve
    })
    let notifyVersionRequestStarted = () => {}
    const versionRequestStarted = new Promise((resolve) => {
      notifyVersionRequestStarted = resolve
    })

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        notifyDriveRequestStarted()
        await driveGate
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'existing-gmail-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )

    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/content')) {
        notifyVersionRequestStarted()
        await versionGate
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 0.9.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await driveRequestStarted

    const gmailCheckbox = page.locator(
      '#script-list input[value="gmail-to-drive-by-labels"]'
    )
    await gmailCheckbox.click()
    await expect(gmailCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toHaveText('Deploy to my account')

    resolveDriveLookup()
    await versionRequestStarted

    await expect(gmailCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
    await expect(page.locator('#btn-deploy')).toHaveText(
      'Re-deploy to my account'
    )

    resolveVersionLookup()
    await expect(
      page.locator('.deploy-badge:has-text("Update available")')
    ).toBeVisible()
    await expect(gmailCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
    await expect(page.locator('#btn-deploy')).toHaveText(
      'Update & Deploy to my account'
    )
  })

  test('keeps deploy button disabled with spinner if Drive lookup resolves mid-deploy (#678)', async ({
    page,
  }) => {
    let resolveDriveLookup = () => {}
    const driveGate = new Promise((resolve) => {
      resolveDriveLookup = resolve
    })
    let notifyDriveRequestStarted = () => {}
    const driveRequestStarted = new Promise((resolve) => {
      notifyDriveRequestStarted = resolve
    })

    let resolveRawFetch = () => {}
    const rawFetchGate = new Promise((resolve) => {
      resolveRawFetch = resolve
    })
    let notifyRawFetchStarted = () => {}
    const rawFetchStarted = new Promise((resolve) => {
      notifyRawFetchStarted = resolve
    })

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        notifyDriveRequestStarted()
        await driveGate
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'existing-briefing-id',
                name: 'Petry-Projects \u2013 Calendar to Briefing Doc',
              },
            ],
          }),
        })
      }
    )

    await mockSuccessfulDeploy(page)
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      notifyRawFetchStarted()
      await rawFetchGate
      await route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: '// @version 1.0.0\nfunction main() {}',
      })
    })

    await signIn(page)
    await driveRequestStarted

    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await rawFetchStarted

    await expect(page.locator('#btn-deploy')).toBeDisabled()
    await expect(page.locator('#btn-deploy')).toContainText('Deploying')

    resolveDriveLookup()
    // Observable effect of the Drive-triggered re-render
    await expect(page.locator('.deploy-badge').first()).toBeVisible()

    // Must remain disabled and in-progress while deployment is still running
    await expect(page.locator('#btn-deploy')).toBeDisabled()
    await expect(page.locator('#btn-deploy')).toContainText('Deploying')

    resolveRawFetch()
    await expect(page.locator('.status-ok')).toContainText('deployed')
    await expect(page.locator('#btn-deploy')).toBeDisabled()
    await expect(page.locator('#btn-deploy')).toHaveText('Deploy to my account')
  })

  test('preserves checked scripts and enabled deploy button when Drive or version lookups fail (#678)', async ({
    page,
  }) => {
    let driveAttempt = 0
    let resolveDriveLookup = () => {}
    let driveGate = new Promise((resolve) => {
      resolveDriveLookup = resolve
    })
    let notifyDriveStarted = () => {}
    let driveStarted = new Promise((resolve) => {
      notifyDriveStarted = resolve
    })

    let resolveVersionLookup = () => {}
    const versionGate = new Promise((resolve) => {
      resolveVersionLookup = resolve
    })
    let notifyVersionStarted = () => {}
    const versionStarted = new Promise((resolve) => {
      notifyVersionStarted = resolve
    })

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        driveAttempt += 1
        notifyDriveStarted()
        await driveGate
        if (driveAttempt === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'Drive unavailable' } }),
          })
        } else {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              files: [
                {
                  id: 'existing-gmail-id',
                  name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
                },
              ],
            }),
          })
        }
      }
    )

    await page.route('https://script.googleapis.com/**', async (route) => {
      if (route.request().url().includes('/content')) {
        notifyVersionStarted()
        await versionGate
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Version check failed' } }),
        })
      } else {
        await route.continue()
      }
    })

    await page.evaluate(() => {
      const origDrive = window.loadExistingDeployments
      const origVersion = window.checkProjectVersion
      window.__driveLookupsDone = 0
      window.__versionChecksDone = 0
      window.loadExistingDeployments = async (...args) => {
        try {
          return await origDrive(...args)
        } finally {
          window.__driveLookupsDone += 1
        }
      }
      window.checkProjectVersion = async (...args) => {
        try {
          return await origVersion(...args)
        } finally {
          window.__versionChecksDone += 1
        }
      }
    })

    // 1. Drive lookup fails with 500 after script selection
    await signIn(page)
    await driveStarted

    const briefingCheckbox = page.locator(
      '#script-list input[value="calendar-to-briefing-doc"]'
    )
    const gmailCheckbox = page.locator(
      '#script-list input[value="gmail-to-drive-by-labels"]'
    )
    await briefingCheckbox.click()
    await expect(briefingCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()

    resolveDriveLookup()
    await page.waitForFunction(() => window.__driveLookupsDone === 1)

    await expect(briefingCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()

    // 2. Re-sign-in where Drive succeeds and version lookup fails with 500
    driveGate = new Promise((resolve) => {
      resolveDriveLookup = resolve
    })
    driveStarted = new Promise((resolve) => {
      notifyDriveStarted = resolve
    })

    await gmailCheckbox.click()
    await signIn(page)
    await driveStarted

    resolveDriveLookup()
    await versionStarted
    await expect(
      page.locator('label[for="script-gmail-to-drive-by-labels"] .deploy-badge')
    ).toHaveText('Deployed')

    resolveVersionLookup()
    await page.waitForFunction(() => window.__versionChecksDone === 1)

    await expect(briefingCheckbox).toBeChecked()
    await expect(gmailCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
  })

  test('unchecks deployed scripts and retains failed script selection on partial deploy failure (#678)', async ({
    page,
  }) => {
    let createCount = 0
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: '// @version 1.0.0\nfunction main() {}',
      })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        createCount += 1
        if (createCount === 1) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ scriptId: 'partial-ok-script-id' }),
          })
        } else {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'Quota exceeded' } }),
          })
        }
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)

    const gmailCheckbox = page.locator(
      '#script-list input[value="gmail-to-drive-by-labels"]'
    )
    const sheetsCheckbox = page.locator(
      '#script-list input[value="calendar-to-sheets"]'
    )
    await gmailCheckbox.click()
    await sheetsCheckbox.click()
    await page.locator('#btn-deploy').click()

    await expect(page.locator('.status-error')).toContainText(
      'Deployed successfully'
    )
    await expect(page.locator('.status-error')).toContainText(
      'Deployment failed'
    )

    // First script deployed and was unchecked; second failed and remains checked for retry
    await expect(gmailCheckbox).not.toBeChecked()
    await expect(
      page.locator('label[for="script-gmail-to-drive-by-labels"] .deploy-badge')
    ).toHaveText('Deployed')
    await expect(sheetsCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
    await expect(page.locator('#btn-deploy')).toHaveText('Deploy to my account')
  })

  test('refreshes Step 2 badge and Step 3 card on Update & Deploy while preserving mid-deploy selections (#678)', async ({
    page,
  }) => {
    let resolveUpload = () => {}
    const uploadGate = new Promise((resolve) => {
      resolveUpload = resolve
    })
    let notifyUploadStarted = () => {}
    const uploadStarted = new Promise((resolve) => {
      notifyUploadStarted = resolve
    })

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'existing-gmail-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )

    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: '// @version 9.9.9\nfunction main() {}',
      })
    })

    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'GET' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 0.0.1\nfunction main() {}',
              },
            ],
          }),
        })
      } else if (method === 'GET' && url.includes('/projects/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            scriptId: 'existing-gmail-id',
            title: 'Petry-Projects \u2013 Gmail to Drive By Labels',
          }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        notifyUploadStarted()
        await uploadGate
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)

    const gmailBadge = page.locator(
      'label[for="script-gmail-to-drive-by-labels"] .deploy-badge'
    )
    await expect(gmailBadge).toHaveText('Update available')
    await expect(page.locator('#version-info-existing-gmail-id')).toContainText(
      'v0.0.1'
    )
    await expect(page.locator('#btn-update-existing-gmail-id')).toBeVisible()

    const gmailCheckbox = page.locator(
      '#script-list input[value="gmail-to-drive-by-labels"]'
    )
    const sheetsCheckbox = page.locator(
      '#script-list input[value="calendar-to-sheets"]'
    )
    await gmailCheckbox.click()
    await expect(page.locator('#btn-deploy')).toHaveText(
      'Update & Deploy to my account'
    )

    await page.locator('#btn-deploy').click()
    await uploadStarted

    // Select another script while the upload is in flight
    await sheetsCheckbox.click()

    resolveUpload()
    await expect(page.locator('.status-ok')).toContainText('deployed')

    // Uploaded script is unchecked and marked current in both Step 2 and Step 3
    await expect(gmailCheckbox).not.toBeChecked()
    await expect(gmailBadge).toHaveText('Deployed')
    await expect(page.locator('#version-info-existing-gmail-id')).toContainText(
      '✓'
    )
    await expect(page.locator('#btn-update-existing-gmail-id')).toBeHidden()

    // Script selected mid-deploy remains checked with deploy button enabled
    await expect(sheetsCheckbox).toBeChecked()
    await expect(page.locator('#btn-deploy')).toBeEnabled()
    await expect(page.locator('#btn-deploy')).toHaveText('Deploy to my account')

    // Re-checking the updated script offers Re-deploy rather than Update & Deploy
    await sheetsCheckbox.click()
    await gmailCheckbox.click()
    await expect(page.locator('#btn-deploy')).toHaveText(
      'Re-deploy to my account'
    )
  })

  test('discards stale pre-deploy version lookup that resolves after upload (#678)', async ({
    page,
  }) => {
    let resolveStaleVersionGet = () => {}
    const staleVersionGate = new Promise((resolve) => {
      resolveStaleVersionGet = resolve
    })
    let notifyVersionGetStarted = () => {}
    const versionGetStarted = new Promise((resolve) => {
      notifyVersionGetStarted = resolve
    })

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'existing-gmail-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )

    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: '// @version 9.9.9\nfunction main() {}',
      })
    })

    let heldVersionGet = false
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'GET' && url.includes('/content')) {
        if (!heldVersionGet) {
          heldVersionGet = true
          notifyVersionGetStarted()
          await staleVersionGate
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              files: [
                {
                  name: 'code',
                  type: 'SERVER_JS',
                  source: '// @version 0.0.1\nfunction main() {}',
                },
              ],
            }),
          })
        } else {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              files: [
                {
                  name: 'code',
                  type: 'SERVER_JS',
                  source:
                    '// @version 0.0.1\nfunction storeEmailsAndAttachments() {}',
                },
              ],
            }),
          })
        }
      } else if (method === 'GET' && url.includes('/projects/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            scriptId: 'existing-gmail-id',
            title: 'Petry-Projects \u2013 Gmail to Drive By Labels',
          }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await page.evaluate(() => {
      const origVersion = window.checkProjectVersion
      window.__staleVersionChecksDone = 0
      window.checkProjectVersion = async (...args) => {
        try {
          return await origVersion(...args)
        } finally {
          window.__staleVersionChecksDone += 1
        }
      }
    })

    await signIn(page)
    await versionGetStarted

    const gmailCheckbox = page.locator(
      '#script-list input[value="gmail-to-drive-by-labels"]'
    )
    const gmailBadge = page.locator(
      'label[for="script-gmail-to-drive-by-labels"] .deploy-badge'
    )
    await expect(gmailBadge).toHaveText('Deployed')

    // Complete upload while the initial GET /content lookup is still pending
    await gmailCheckbox.click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-ok')).toContainText('deployed')

    // Release the outdated GET /content response and wait for checkProjectVersion
    // itself to finish parsing the body and running its post-await logic
    resolveStaleVersionGet()
    await page.waitForFunction(() => window.__staleVersionChecksDone === 1)

    // Stale response must not restore Update available in Step 2 or Step 3
    await expect(gmailBadge).toHaveText('Deployed')
    await expect(page.locator('#version-info-existing-gmail-id')).toContainText(
      '✓'
    )
    await expect(page.locator('#btn-update-existing-gmail-id')).toBeHidden()

    await gmailCheckbox.click()
    await expect(page.locator('#btn-deploy')).toHaveText(
      'Re-deploy to my account'
    )
  })

  test('falls back to localStorage recovery when Drive listing returns 403', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels':
            'stored-after-403-id',
        })
      )
    })
    let driveForbiddenCount = 0
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        driveForbiddenCount += 1
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Insufficient perms' } }),
        })
      }
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      if (
        route.request().url().includes('/projects/stored-after-403-id/content')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 1.0.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(
      page.locator('label[for="script-gmail-to-drive-by-labels"] .deploy-badge')
    ).toHaveText('Deployed')
    await expect(
      page.locator('#btn-configure-stored-after-403-id')
    ).toBeVisible()
    expect(driveForbiddenCount).toBeGreaterThan(0)
  })

  test('preserves Drive-listed card when also recovering another project from localStorage', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'calendar-to-sheets\nPetry-Projects \u2013 Calendar to Sheets':
            'stored-cal-id',
        })
      )
    })
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'drive-gmail-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/projects/drive-gmail-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 1.0.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/stored-cal-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: '// @version 1.0.0\nfunction main() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(
      page.locator('label[for="script-gmail-to-drive-by-labels"] .deploy-badge')
    ).toHaveText('Deployed')
    await expect(
      page.locator('label[for="script-calendar-to-sheets"] .deploy-badge')
    ).toHaveText('Deployed')
    await expect(page.locator('#btn-configure-drive-gmail-id')).toBeVisible()
    await expect(page.locator('#btn-configure-stored-cal-id')).toBeVisible()
  })

  test('links an existing project by URL on empty Drive and empty storage, rejecting invalid IDs without fetch', async ({
    page,
  }) => {
    let postProjectsCount = 0
    let putContentUrls = []
    let linkLookupCount = 0

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        })
      }
    )
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: '// @version 1.0.0\nfunction main() {}',
      })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'POST' && url.endsWith('/projects')) {
        postProjectsCount += 1
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'should-not-be-created' }),
        })
      } else if (
        method === 'GET' &&
        url.includes('/projects/linked-existing-123/content')
      ) {
        linkLookupCount += 1
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else if (
        method === 'GET' &&
        url.endsWith('/projects/linked-existing-123')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'linked-existing-123' }),
        })
      } else if (method === 'PUT' && url.includes('/content')) {
        putContentUrls.push(url)
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        linkLookupCount += 1
        await route.continue()
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )

    await page.locator('#recover-existing-details summary').click()
    await page
      .locator('#recover-catalog-id')
      .selectOption('gmail-to-drive-by-labels')
    await page
      .locator('#recover-script-id')
      .fill('https://script.google.com/d/bad!id/edit')
    await page.locator('#btn-link-project').click()
    await expect(page.locator('.status-error')).toContainText(
      'Invalid Apps Script project ID'
    )
    expect(linkLookupCount).toBe(0)

    await page
      .locator('#recover-script-id')
      .fill('https://script.google.com/d/linked-existing-123/edit')
    await page.locator('#btn-link-project').click()
    await expect(page.locator('.status-ok')).toContainText(
      'linked-existing-123'
    )
    await expect(
      page.locator('label[for="script-gmail-to-drive-by-labels"] .deploy-badge')
    ).toHaveText('Deployed')
    await expect(
      page.locator('#btn-configure-linked-existing-123')
    ).toBeVisible()

    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-ok')).toContainText('deployed')
    expect(postProjectsCount).toBe(0)
    expect(
      putContentUrls.some((u) => u.includes('/projects/linked-existing-123/'))
    ).toBe(true)
  })

  test('link existing project rejects unrelated non-suite projects', async ({
    page,
  }) => {
    await page.route('https://script.googleapis.com/**', async (route) => {
      if (
        route.request().url().includes('/projects/unrelated-proj-1/content')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: 'function main() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.evaluate(() => {
      document.getElementById('recover-catalog-id').value =
        'gmail-to-drive-by-labels'
      document.getElementById('recover-script-id').value = 'unrelated-proj-1'
    })
    await page.evaluate(() => window.linkExistingProject())
    await expect(page.locator('.status-error')).toContainText(
      'does not contain expected entry point'
    )
    const stored = await page.evaluate(() =>
      localStorage.getItem('gas_copilot_deployed')
    )
    expect(stored || '{}').not.toContain('unrelated-proj-1')
  })

  test('bootstraps CombSmith GTM container and queues gtm.js start event', async ({
    page,
  }) => {
    await page.goto(PAGE_URL)
    const gtmSrc = await page
      .locator(
        'script[src="https://www.googletagmanager.com/gtm.js?id=GTM-TMXX4M9D"]'
      )
      .getAttribute('src')
    expect(gtmSrc).toBe(
      'https://www.googletagmanager.com/gtm.js?id=GTM-TMXX4M9D'
    )
    const events = await page.evaluate(() =>
      Array.from(window.dataLayer || []).map((entry) => entry.event)
    )
    expect(events).toContain('gtm.js')
  })

  test('re-sign-in clears prior account state and ignores stale Drive responses', async ({
    page,
  }) => {
    let driveCall = 0
    let releaseFirstDrive
    const firstDriveGate = new Promise((resolve) => {
      releaseFirstDrive = resolve
    })
    let resolveFirstResponse
    const firstResponseFulfilled = new Promise((resolve) => {
      resolveFirstResponse = resolve
    })
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        driveCall += 1
        if (driveCall === 1) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              files: [
                {
                  id: 'acct1-existing-id',
                  name: 'OrganizerBot \u2013 Gmail to Drive By Labels',
                },
              ],
            }),
          })
          return
        }
        if (driveCall === 2) {
          await firstDriveGate
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              files: [
                {
                  id: 'acct2-stale-id',
                  name: 'OrganizerBot \u2013 Calendar to Sheets',
                },
              ],
            }),
          })
          resolveFirstResponse()
          return
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        })
      }
    )

    // First sign-in populates Account 1's card and badge before re-auth.
    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(page.locator('#config-card-acct1-existing-id')).toHaveCount(1)

    // Second sign-in starts a slow Drive lookup, third supersedes it.
    await signIn(page)
    await expect(page.locator('#config-card-acct1-existing-id')).toHaveCount(0)
    await expect(
      page.locator('label[for="script-gmail-to-drive-by-labels"] .deploy-badge')
    ).toHaveCount(0)
    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    releaseFirstDrive()
    await firstResponseFulfilled
    // Trigger a microtask/render flush by waiting on a harmless DOM evaluation.
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
    )
    await expect(page.locator('#config-card-acct2-stale-id')).toHaveCount(0)
    const stored = await page.evaluate(() =>
      localStorage.getItem('gas_copilot_deployed')
    )
    expect(stored || '{}').not.toContain('acct2-stale-id')
  })

  test('falls back to legacy Petry-Projects localStorage key when Drive returns empty', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels':
            'legacy-stored-id',
        })
      )
    })
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        })
      }
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      if (
        route.request().url().includes('/projects/legacy-stored-id/content')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(page.locator('#config-card-legacy-stored-id')).toHaveCount(1)
  })

  test('Drive listing deduplicates duplicate titles and prefers OrganizerBot over legacy Petry-Projects', async ({
    page,
  }) => {
    let capturedUrl = ''
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        capturedUrl = route.request().url()
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: 'legacy-newest-id',
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
              {
                id: 'primary-new-id',
                name: 'OrganizerBot \u2013 Gmail to Drive By Labels',
              },
              {
                id: 'primary-old-dup-id',
                name: 'OrganizerBot \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    expect(capturedUrl).toContain('orderBy=modifiedTime%20desc')
    await expect(page.locator('#config-card-primary-new-id')).toHaveCount(1)
    await expect(page.locator('#config-card-legacy-newest-id')).toHaveCount(0)
    await expect(page.locator('#config-card-primary-old-dup-id')).toHaveCount(0)
  })

  test('findStoredDeployments ignores a stored project belonging to another catalog script', async ({
    page,
  }) => {
    await page.evaluate(() => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({
          'gmail-to-drive-by-labels\nOrganizerBot \u2013 Gmail to Drive By Labels':
            'wrong-stored-type-id',
        })
      )
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      if (
        route.request().url().includes('/projects/wrong-stored-type-id/content')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: 'function generateWeeklyBriefing() {}',
              },
            ],
          }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(page.locator('#config-card-wrong-stored-type-id')).toHaveCount(
      0
    )
  })

  test('linkExistingProject rejects non-script.google.com URLs and re-checks storage after confirm', async ({
    page,
  }) => {
    let apiRequests = 0
    await page.route('https://script.googleapis.com/**', async (route) => {
      apiRequests += 1
      if (route.request().url().includes('/projects/new-linked-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: 'function storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else {
        await route.fulfill({ status: 404, body: '{}' })
      }
    })

    await signIn(page)
    for (const [badUrl, expectedText] of [
      [
        'https://evil.example.com/d/bad-host-id/edit',
        'Only https://script.google.com URLs are supported.',
      ],
      [
        '//evil.example.com/d/bad-host-id/edit',
        'Only https://script.google.com URLs are supported.',
      ],
      [
        'evil.example.com/d/bad-host-id/edit',
        'Only https://script.google.com URLs are supported.',
      ],
      [
        'http://script.google.com/d/bad-host-id/edit',
        'Only https://script.google.com URLs are supported.',
      ],
      [
        'https://script.google.com/?next=/d/bad-host-id',
        'Invalid Apps Script project ID.',
      ],
    ]) {
      apiRequests = 0
      await page.evaluate((u) => {
        document.getElementById('status-area').style.display = 'none'
        const msg = document.getElementById('status-msg')
        msg.className = ''
        msg.innerHTML = ''
        document.getElementById('recover-catalog-id').value =
          'gmail-to-drive-by-labels'
        document.getElementById('recover-script-id').value = u
      }, badUrl)
      await page.evaluate(() => window.linkExistingProject())
      await expect(page.locator('.status-error')).toContainText(expectedText)
      expect(apiRequests).toBe(0)
    }

    const key =
      'gmail-to-drive-by-labels\nOrganizerBot \u2013 Gmail to Drive By Labels'
    await page.evaluate((k) => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({ [k]: 'original-id' })
      )
      document.getElementById('recover-script-id').value = 'new-linked-id'
      window.confirm = () => {
        localStorage.setItem(
          'gas_copilot_deployed',
          JSON.stringify({ [k]: 'other-tab-id' })
        )
        return true
      }
    }, key)
    await page.evaluate(() => window.linkExistingProject())
    await expect(page.locator('.status-error')).toContainText(
      'changed while linking'
    )
    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('gas_copilot_deployed') || '{}')
    )
    expect(stored[key]).toBe('other-tab-id')
  })

  test('falls back to legacy stored ID when primary stored ID returns 404 (recovery and deploy)', async ({
    page,
  }) => {
    const primaryKey =
      'gmail-to-drive-by-labels\nOrganizerBot \u2013 Gmail to Drive By Labels'
    const legacyKey =
      'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels'
    await page.evaluate(
      ({ pk, lk }) => {
        localStorage.setItem(
          'gas_copilot_deployed',
          JSON.stringify({
            [pk]: 'primary-404-id',
            [lk]: 'legacy-live-id',
          })
        )
      },
      { pk: primaryKey, lk: legacyKey }
    )
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        })
      }
    )
    let createdProject = false
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/projects/primary-404-id')) {
        await route.fulfill({ status: 404, body: '{}' })
      } else if (url.includes('/projects/legacy-live-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/legacy-live-id')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'legacy-live-id' }),
        })
      } else if (
        route.request().method() === 'POST' &&
        url.endsWith('/projects')
      ) {
        createdProject = true
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'should-not-create' }),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(page.locator('#config-card-legacy-live-id')).toHaveCount(1)

    const resolvedId = await page.evaluate(() =>
      resolveProjectId(
        'gmail-to-drive-by-labels',
        'OrganizerBot \u2013 Gmail to Drive By Labels',
        ''
      )
    )
    expect(resolvedId).toBe('legacy-live-id')
    expect(createdProject).toBe(false)
    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('gas_copilot_deployed') || '{}')
    )
    expect(stored[primaryKey]).toBe('primary-404-id')
    expect(stored[legacyKey]).toBe('legacy-live-id')
  })

  test('saveConfig skips stale UI updates if user re-signs in while PUT is pending', async ({
    page,
  }) => {
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    let notifyPutStarted
    const putStarted = new Promise((resolve) => {
      notifyPutStarted = resolve
    })
    let releasePut
    const putGate = new Promise((resolve) => {
      releasePut = resolve
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (url.includes('/projects/save-stale-id/content') && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'config',
                type: 'SERVER_JS',
                source: '// old',
              },
              {
                name: 'code',
                type: 'SERVER_JS',
                source: 'function generateWeeklyBriefing() {}',
              },
            ],
          }),
        })
      } else if (
        url.includes('/projects/save-stale-id/content') &&
        method === 'PUT'
      ) {
        notifyPutStarted()
        await putGate
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({}),
        })
      } else {
        await route.continue()
      }
    })

    await signIn(page)
    await page.evaluate(() => {
      renderConfigCards([
        {
          scriptId: 'save-stale-id',
          catalogId: 'calendar-to-briefing-doc',
          title: 'Test',
        },
      ])
      toggleConfigForm('save-stale-id', 'calendar-to-briefing-doc')
      window.__oldBtn = document.querySelector(
        '#config-form-save-stale-id .btn-primary'
      )
      window.__staleSave = saveConfig(
        'save-stale-id',
        'calendar-to-briefing-doc'
      )
    })
    await putStarted
    await page.evaluate(() => {
      // Simulate re-sign-in mounting a fresh card and advancing authGeneration
      authGeneration += 1
      renderedConfigCards.clear()
      document.getElementById('step3-scripts').innerHTML = ''
      renderConfigCards([
        {
          scriptId: 'save-stale-id',
          catalogId: 'calendar-to-briefing-doc',
          title: 'Test',
        },
      ])
    })
    releasePut()
    const outcome = await page.evaluate(async () => {
      await window.__staleSave
      showSetupCta('missing-id')
      return {
        oldBtnConnected: window.__oldBtn.isConnected,
        oldBtnText: window.__oldBtn.textContent,
        oldBtnBg: window.__oldBtn.style.background,
        freshSetupHtml:
          document.getElementById('setup-section-save-stale-id')?.innerHTML ??
          null,
      }
    })
    expect(pageErrors).toEqual([])
    expect(outcome.oldBtnConnected).toBe(false)
    expect(outcome.oldBtnText).toBe('Saving...')
    expect(outcome.oldBtnBg).toBe('')
    expect(outcome.freshSetupHtml).toBe('')
    await expect(page.locator('.status-error')).toHaveCount(0)
  })

  test('resolveProjectId rejects primary project belonging to another catalog script and reuses legacy project', async ({
    page,
  }) => {
    const primaryKey =
      'gmail-to-drive-by-labels\nOrganizerBot \u2013 Gmail to Drive By Labels'
    const legacyKey =
      'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels'
    await page.evaluate(
      ({ pk, lk }) => {
        localStorage.setItem(
          'gas_copilot_deployed',
          JSON.stringify({
            [pk]: 'primary-wrong-owner-id',
            [lk]: 'legacy-right-owner-id',
          })
        )
      },
      { pk: primaryKey, lk: legacyKey }
    )
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        })
      }
    )
    let createdProject = false
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/projects/primary-wrong-owner-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: 'function generateWeeklyBriefing() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/primary-wrong-owner-id')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'primary-wrong-owner-id' }),
        })
      } else if (url.includes('/projects/legacy-right-owner-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/legacy-right-owner-id')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'legacy-right-owner-id' }),
        })
      } else if (
        route.request().method() === 'POST' &&
        url.endsWith('/projects')
      ) {
        createdProject = true
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: 'should-not-create' }),
        })
      } else {
        await route.fulfill({ status: 404, body: '{}' })
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(
      page.locator('#config-card-legacy-right-owner-id')
    ).toHaveCount(1)
    const resolvedId = await page.evaluate(() =>
      resolveProjectId(
        'gmail-to-drive-by-labels',
        'OrganizerBot \u2013 Gmail to Drive By Labels',
        ''
      )
    )
    expect(resolvedId).toBe('legacy-right-owner-id')
    expect(createdProject).toBe(false)
  })

  test('newer link of recovered legacy ID survives stale recovery cleanup', async ({
    page,
  }) => {
    const legacyKey =
      'gmail-to-drive-by-labels\nPetry-Projects \u2013 Gmail to Drive By Labels'
    const otherKey =
      'calendar-to-briefing-doc\nOrganizerBot \u2013 Calendar to Briefing Doc'
    await page.evaluate(
      ({ lk, ok }) => {
        localStorage.setItem(
          'gas_copilot_deployed',
          JSON.stringify({
            [lk]: 'legacy-shared-id',
            [ok]: 'slow-other-id',
          })
        )
      },
      { lk: legacyKey, ok: otherKey }
    )
    let notifySlowStarted
    const slowStarted = new Promise((resolve) => {
      notifySlowStarted = resolve
    })
    let releaseSlow
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve
    })
    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ files: [] }),
        })
      }
    )
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      if (url.includes('/projects/legacy-shared-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/slow-other-id/content')) {
        notifySlowStarted()
        await slowGate
        await route.fulfill({ status: 404, body: '{}' })
      } else {
        await route.fulfill({ status: 404, body: '{}' })
      }
    })

    await signIn(page)
    await slowStarted
    // Wait until the fast legacy recovery has populated deployedScripts
    await page.waitForFunction(
      () =>
        deployedScripts.get('gmail-to-drive-by-labels')?.scriptId ===
        'legacy-shared-id'
    )
    // User links the same legacy ID while the other catalog lookup is still pending
    await page.evaluate(() => {
      document.getElementById('recover-catalog-id').value =
        'gmail-to-drive-by-labels'
      document.getElementById('recover-script-id').value = 'legacy-shared-id'
      return window.linkExistingProject()
    })
    releaseSlow()
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    const entry = await page.evaluate(() =>
      deployedScripts.get('gmail-to-drive-by-labels')
    )
    expect(entry).toEqual({
      scriptId: 'legacy-shared-id',
      title: 'OrganizerBot \u2013 Gmail to Drive By Labels',
    })
  })

  test('redeploy targets the displayed legacy Drive project instead of a different stored primary project', async ({
    page,
  }) => {
    const primaryKey =
      'gmail-to-drive-by-labels\nOrganizerBot \u2013 Gmail to Drive By Labels'
    await page.evaluate((pk) => {
      localStorage.setItem(
        'gas_copilot_deployed',
        JSON.stringify({ [pk]: 'other-stored-primary-id' })
      )
    }, primaryKey)

    let driveId = 'shown-legacy-drive-id'
    let conflictMode = false
    const puts = []

    await page.route(
      'https://www.googleapis.com/drive/v3/files**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                id: driveId,
                name: 'Petry-Projects \u2013 Gmail to Drive By Labels',
              },
            ],
          }),
        })
      }
    )
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        body: '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
      })
    })
    await page.route('https://script.googleapis.com/**', async (route) => {
      const url = route.request().url()
      const method = route.request().method()
      if (method === 'PUT') {
        puts.push(url)
        await route.fulfill({ status: 200, body: '{}' })
      } else if (url.includes('/projects/shown-legacy-drive-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/shown-conflict-drive-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source: 'function generateWeeklyBriefing() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/other-stored-primary-id/content')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            files: [
              {
                name: 'code',
                type: 'SERVER_JS',
                source:
                  '// @version 1.0.0\nfunction storeEmailsAndAttachments() {}',
              },
            ],
          }),
        })
      } else if (url.includes('/projects/')) {
        const id = url.split('/projects/')[1].split('/')[0]
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ scriptId: id }),
        })
      } else {
        await route.fulfill({ status: 404, body: '{}' })
      }
    })

    await signIn(page)
    await page.waitForFunction(
      () => document.body.dataset.deploymentsLoaded === 'true'
    )
    await expect(
      page.locator('#config-card-shown-legacy-drive-id')
    ).toHaveCount(1)

    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-ok')).toContainText('deployed')

    expect(puts).toHaveLength(1)
    expect(puts[0]).toContain('/projects/shown-legacy-drive-id/content')
    expect(puts[0]).not.toContain('other-stored-primary-id')

    // Now verify conflicting displayed project fails loudly rather than overwriting other-stored-primary-id
    puts.length = 0
    driveId = 'shown-conflict-drive-id'
    conflictMode = true
    await page.evaluate(() => {
      deployedScripts.set('gmail-to-drive-by-labels', {
        scriptId: 'shown-conflict-drive-id',
        title: 'Petry-Projects \u2013 Gmail to Drive By Labels',
      })
    })
    await page
      .locator('#script-list input[value="gmail-to-drive-by-labels"]')
      .click()
    await page.locator('#btn-deploy').click()
    await expect(page.locator('.status-error')).toContainText(
      'contains code for'
    )
    expect(conflictMode).toBe(true)
    expect(puts).toHaveLength(0)
  })
})
