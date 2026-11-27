# prnt-fetcher

A small Node.js app that shows how easy it is to browse other people's "unlisted" screenshots on [prnt.sc](https://prnt.sc) (Lightshot). It guesses random screenshot IDs, downloads the ones that exist into `/tmp`, and shows them in a viewer in your browser.

It's a demonstration of a common design flaw, not a tool for collecting other people's data. Please read [Use it responsibly](#use-it-responsibly) before running it.

## Why short, guessable IDs are a bad idea

A Lightshot link looks like `https://prnt.sc/7fq2mb`. Anyone who has the link can open the screenshot without logging in. People treat that as private because the link was never posted anywhere. It isn't private.

The ID is 6 characters of `a-z0-9`, which gives 36⁶ ≈ 2.2 billion possible IDs. That sounds like a lot, but:

- **The IDs are packed tightly.** Older IDs were handed out more or less in order, and hundreds of millions of screenshots have been uploaded. A random guess hits a real screenshot often enough that this script usually finds one within a few tries.
- **Guessing is cheap.** One HTTP request per guess, no login, no CAPTCHA. Even at one request per second, a script sees thousands of screenshots a day.
- **The link is the only protection.** No password, no expiry, no check of who is asking. If you can guess the ID, you're in.

This class of bug is called **insecure direct object reference (IDOR)** or **enumeration**. The same mistake shows up in invoice links, file shares, order pages and "reset password" URLs.

**How to build it properly:**

- Use long random IDs, at least 128 bits (e.g. UUIDv4 or 22+ random URL-safe characters). Then guessing one is practically impossible.
- Never use auto-increment database IDs in public URLs.
- If something is private, check permissions on every request. Don't rely on the link being secret.
- Let links expire, and rate-limit or block clients that request many IDs that don't exist.

## Why it matters what you upload, and where

If you run this viewer for a few minutes, you'll see what people put into "unlisted" screenshots: chat logs, email addresses, home addresses, bank and order details, game account logins, API keys and passwords in config files, internal company dashboards.

Almost none of these people meant to publish anything. They wanted to show one thing to one friend.

Before you upload or share something:

- **"Unlisted" or "anyone with the link" means public.** Links get guessed, forwarded, indexed, leaked in logs and browser history.
- **Look at the whole image.** Crop to what matters, and blur names, emails, tokens, tabs and notifications in the background.
- **Prefer tools with real access control.** Send the file directly, or use a share that requires a login.
- **Assume it's permanent.** Deleting it later doesn't undo copies already made, including copies made by scripts like this one.
- **Rotate secrets that leak.** If a password or key ever appeared in a screenshot you shared, change it.

## Running it

Requires **Node.js 18 or newer** (it uses the built-in `fetch`). There are no dependencies to install.

```bash
node prnt-fetcher.js
```

Then open **http://localhost:9000**.

Downloaded images are saved in `/tmp/prnt-fetcher`, which is usually wiped on reboot.

### Options

| Setting | Default | What it does |
| --- | --- | --- |
| First argument or `PORT` | `9000` | Port for the viewer, e.g. `node prnt-fetcher.js 8080` |
| `HOST` | `127.0.0.1` | Set to `0.0.0.0` to open the viewer from your phone on the same Wi-Fi |
| `RATE` | `1` | Maximum requests per second to remote sites |
| `PRNT_DIR` | `/tmp/prnt-fetcher` | Where images are saved |

Example:

```bash
RATE=0.5 HOST=0.0.0.0 node prnt-fetcher.js 8080
```

With `HOST=0.0.0.0`, anyone on your network can open the viewer and delete images. Only use it on a network you trust.

### Controls

| Key | Action |
| --- | --- |
| `→` / `Space` / `l` | Next image (forward through history, then fetch a new one) |
| `←` / `h` | Previous image |
| `a` | Start or stop the slideshow (every 3 s) |
| `s` | Save the image to your device |
| `z` or click the image | Toggle fit-to-screen and full size |
| `o` | Open the original on prnt.sc |
| `Delete` / `x` | Delete the image from `/tmp` |
| `Home` / `End` | First / last image |

On a phone, swipe left and right to browse and use the buttons at the bottom.

## How it works

1. The server picks a random 6-character ID and requests `https://prnt.sc/<id>`.
2. It finds the image URL in the page and skips removed screenshots and dead imgur links.
3. It downloads the image and saves it as `/tmp/prnt-fetcher/<id>.<ext>`.
4. It keeps up to 4 images ready ahead of the viewer, so "Next" is usually instant.

Every outgoing request goes through one rate limiter (1 per second by default). If a site answers 429, 403 or 503, the app pauses all requests: for the time given in the site's `Retry-After` header if there is one, otherwise starting at 5 s and doubling up to 5 minutes.

## Use it responsibly

The screenshots belong to real people and often contain personal data.

- Keep the default rate limit or lower it. Don't run it to mass-download.
- Don't republish, share or search for people in what you find.
- If you find credentials or sensitive company data, don't use them. Report them to the affected party or to Lightshot.
- Delete what you downloaded when you're done: `rm -rf /tmp/prnt-fetcher`.
- Automated access may break the site's terms of service, and collecting personal data may be regulated where you live (for example, GDPR in the EU). You are responsible for how you use this.
