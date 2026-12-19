// Also used after password submission, when inspection must never trigger another action.
const challengeCheck = String.raw`
		const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible'
		const all = (selector, root = document) => Array.from(root.querySelectorAll(selector)).filter(visible)
		const code = all('[autocomplete~=one-time-code],input[name*=otp i],input[name*=verification i]').length
		if (code || /check your (email|inbox)|enter (the |your )?(verification |security |login )?code|magic link sent|two-factor authentication/i.test(document.body.innerText)) return 'verification'
		if (/^just a moment/i.test(document.title) || all('iframe[title*=challenge i],iframe[title*=captcha i]').length) return 'challenge'
`
export const afterPassword = `(() => {${challengeCheck}return 'unknown'})()`

// Keep the same exclusion rules at discovery, email entry and password submission.
export const nonLoginRoute =
	/sign[ _-]?up|register|registration|create[ _-]?account|reset|recover|newsletter|subscribe/i
export const consentCheck = String.raw`form => Array.from(form.elements).some(el =>
		el.matches('input[type=checkbox],input[type=radio]') &&
		/terms|accept|agree|consent|privacy|subscribe/i.test([el.name,el.id,el.getAttribute('aria-label'),...Array.from(el.labels || [], l => l.innerText)].join(' ')))`

// Runs in the fresh browser. Only fixed state names (never page text or field values) leave it.
export function signInStep(url: string, opened: string[], submitted: boolean, marker: string, email?: string) {
	return String.raw`(() => {
		const saved = new URL(${JSON.stringify(url)})
		const opened = ${JSON.stringify(opened)}
		const submitted = ${submitted}
		const mark = el => el.setAttribute('data-amp-signin', '${marker}')
		if (location.origin !== saved.origin || location.username || location.password) return 'external'
		const loginPath = /\/(?:login|sign-?in)\/?$/i.test(location.pathname)
		if (!submitted && location.href !== saved.href && !(opened.length && loginPath && !location.search && !location.hash)) return 'stop'
		${challengeCheck}
		const label = el => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim()
		const buttons = all('button,input[type=submit],[role=button],a[href]')
		const passwords = all('input[type=password]')
		const fields = all('input[type=email],input[type=text],input:not([type]),input[type=tel],input[type=number]')
		const emailButton = el => /^(continue( with (your )?e-?mail)?|next|sign ?in|log ?in|send (me )?(a )?((sign-in|login|magic) )?(link|code))$/i.test(label(el))
		const unrelated = el => el.form && ${nonLoginRoute}.test(decodeURIComponent(el.form.action))
		const logins = passwords.filter(el => !el.autocomplete.includes('new-password') && !unrelated(el))
		const emails = fields.filter(el => {
			if (el.type !== 'email' && !/email|username/i.test([el.autocomplete, el.name, el.placeholder, el.getAttribute('aria-label')].join(' '))) return false
			if (unrelated(el) || (el.form && passwords.some(p => p.form === el.form))) return false
			return !el.form || buttons.some(button => button.form === el.form && emailButton(button))
		})
		if (logins.length > 1 || (!submitted && logins.length + emails.length > 1)) return 'ambiguous'
		const active = logins[0] || emails[0]
		const container = active?.closest('dialog,[role=dialog]') || document.body
		const headings = all('h1,h2,[role=heading]',container).filter(el => !el.closest('form') || el.closest('form') === active?.form).map(label).join(' ')
		const consent = ${consentCheck}
		const needsReview = () => {
			if (active?.form && consent(active.form)) return true
			if (/sign[ -]?up|register|create (an? |your )?account|subscribe|reset password/i.test(headings)) return true
			const copy = container.innerText.replace(/\s+/g, ' ')
			if (/by (continuing|clicking|signing).{0,100}(agree|accept|consent|create)|sign[ -]?in (or|\/) sign[ -]?up|sign[ -]?up (or|\/) sign[ -]?in/i.test(copy)) return true
			// A separate registration link does not turn a login form into a signup form.
			const form = active?.form || container
			return /create (an? |your )?account/i.test(form.innerText) && !all('a[href]',form).some(el => /^create (an? |your )?account$/i.test(label(el)))
		}
		if (active && needsReview()) return 'review'
		if (logins.length) {
			if (!active.form && (document.forms.length || passwords.length > 1)) return 'ambiguous'
			mark(active)
			return document.forms.length > 1 || document.querySelectorAll('input[type=password]').length > 1 ? 'multi-password' : 'password'
		}
		if (submitted) return 'wait'
		if (!emails.length) {
			if (passwords.length) return 'stop'
			for (const [name, pattern] of [['email', /^(continue|sign in|log in) with (your )?e-?mail$/i], ['login', /^(sign|log) ?in$/i]]) {
				const matches = buttons.filter(el => pattern.test(label(el)) && !el.disabled && !el.form)
				if (opened.includes(name) || matches.length !== 1) continue
				const button = matches[0]
				if (button.closest('form') || button.target || button.hasAttribute('formaction')) return 'stop'
				if (button.href) {
					const link = new URL(button.href)
					if (link.origin !== saved.origin || link.search || link.hash || !/\/(?:login|sign-?in)\/?$/i.test(link.pathname)) return 'stop'
				}
				mark(button)
				return name
			}
			if (buttons.some(el => /passkey|single sign-on|saml sso|continue with (google|apple|microsoft)/i.test(label(el)))) return 'challenge'
			return 'wait'
		}
		const input = emails[0]
		const form = input.form
		const scope = form || input.closest('dialog,[role=dialog]') || document
		if (fields.filter(el => el.form === form).length !== 1) return 'stop'
		const submit = buttons.filter(el => scope.contains(el) && emailButton(el))
		if (submit.length !== 1 || input.disabled || input.readOnly || submit[0].tagName === 'A') return 'stop'
		const button = submit[0]
		const path = form ? new URL(form.action) : new URL(location.href)
		if (path.origin !== saved.origin || path.username || path.password || button.form !== form && (button.form || form)) return 'stop'
		if (form?.target || button.hasAttribute('formaction') || button.hasAttribute('formmethod') || button.hasAttribute('formtarget')) return 'stop'
		if (form && form.method !== 'post' && (form.hasAttribute('action') || form.hasAttribute('method') || input.name)) return 'stop'
		if (path.search || path.hash || ${nonLoginRoute}.test(decodeURIComponent(path.pathname + ' ' + location.pathname))) return 'stop'
		if (!opened.length && !loginPath && !/log ?in|sign ?in/i.test(document.title + ' ' + headings + ' ' + label(button))) return 'stop'
		const address = ${JSON.stringify(email ?? '')}
		if (!address) return 'address'
		if (input.value && input.value !== address) return 'stop'
		if (!input.value) {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, address)
			input.dispatchEvent(new Event('input', { bubbles: true }))
			input.dispatchEvent(new Event('change', { bubbles: true }))
			return 'filled'
		}
		if (button.disabled || button.getAttribute('aria-disabled') === 'true' || !input.checkValidity()) return 'wait'
		// Refuse a changed action, and never let a JavaScript-only form fall back to a GET.
		const unchanged = () => location.origin === saved.origin && !needsReview() && input.form === form &&
			(!form || (form.action === path.href && !form.target && button.form === form)) &&
			!button.matches('[formaction],[formmethod],[formtarget]')
		button.addEventListener('click', event => {
			if (!unchanged()) { event.preventDefault(); event.stopImmediatePropagation() }
		}, {capture:true, once:true})
		if (form) {
			const policy = document.createElement('meta')
			policy.httpEquiv = 'Content-Security-Policy'
			policy.content = "form-action 'self'"
			document.head.append(policy)
			window.addEventListener('submit', event => {
				if (event.target === form && (form.method !== 'post' || !unchanged())) event.preventDefault()
			}, {once:true})
		}
		mark(button)
		return 'send'
	})()`
}
