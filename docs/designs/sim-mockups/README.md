# Live page mock-ups

A picture of the live page that `../simulators.md` describes, for approval A4. Where the two disagree, `../sim-host.md`
wins. The app on the sim is made up. The words are the ones to ship.

Open `live.html` in a browser. `?state=` picks one of: `agent`, `you`, `checking`, `watching`, `back`, `lost`,
`starting`, `ended`, `link-ended`. Add `&theme=dark` for dark, and `&sheet=1` on a narrow window for the sheet.
**Take over** and **Hand back** work.

The page has some things these pictures do not show: **Stop the sim** can be undone for 5 seconds, a touch screen has a
**Keyboard** button, a phone held sideways hides the tape, and a line on the sim says that Escape leaves it.

It uses the console's own tokens, fonts and logo from `packages/torq-dashboard/src/styles`. `art.js` holds the logo and
icons (lucide, ISC).

```sh
PLAYWRIGHT_DIR=packages/torq-dashboard node docs/designs/sim-mockups/shoot.mjs <out dir> agent you:dark agent:phone
```
