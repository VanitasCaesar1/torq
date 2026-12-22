# What has been proven about the simulators

Every row ran on a real Android emulator, on GitHub's `ubuntu-24.04` machine (x86_64 Linux, 4 CPUs, 16 GB, KVM), on 22 December 2026, unless it says otherwise. The runs are in the repository's Actions tab. The rows under "Not run" have no result yet.

The apps: a new React Native 0.89 app from the community template, and a new NitroUI 0.3 app, made by `scripts/lib/proof-app.ts`. The commands came from the packed npm package, as a user would install it.

## Does a check tell a good update from a bad one?

Run [50935464505](https://github.com/VanitasCaesar1/torq/actions/runs/50935464505), commit `f47dac9e`, `sim-repeat.yml`, both frameworks. The goal was 200 good updates with none called bad, and 220 bad ones with none called good.

| Update | Result | As expected |
| --- | --- | --- |
| Good | `healthy` | 200 of 200 |
| Throws while loading | `rolled_back` (`js_error` 20, `not_marked` 20) | 40 of 40 |
| Throws on render | `rolled_back`, `js_error` | 40 of 40 |
| Throws at 3 seconds | `rolled_back`, `js_error` | 40 of 40 |
| Aborts in native code (React Native) | `rolled_back`, `not_marked` | 20 of 20 |
| Hangs | `rolled_back`, `not_marked` | 40 of 40 |
| Needs a native class the build lacks (NitroUI) | `refused`, `incompatible` | 20 of 20 |
| Its process is killed (React Native) | `rolled_back`, `not_marked` | 20 of 20 |

## The other results of a check

Run [51077453768](https://github.com/VanitasCaesar1/torq/actions/runs/51077453768), commit `39078ea6`, CI's `sim` job. It runs each case once on every change.

| Case | Result |
| --- | --- |
| Another app is opened over a good update | React Native: `inconclusive`, `not_in_front`. NitroUI: `healthy` |
| Good, in an app that waits for the check and asks for a permission (React Native) | `healthy` |
| The build is broken before the update | `broken_before_update` |
| The native code changed since the build (React Native) | `needs_store_build` |
| Good, with every extra, and a command that finds the sim as it was | `healthy` |
| `torq publish --require-check` | Lets the checked code through and refuses other code |

## A sim host

Two runs of `scripts/sim-host-proof.ts` at commit `59def32e`: [51083443812](https://github.com/VanitasCaesar1/torq/actions/runs/51083443812) with React Native on two machines, and [51089653691](https://github.com/VanitasCaesar1/torq/actions/runs/51089653691) with both frameworks and three more cases (`829669c7` adds only the cases). The host ran in Docker on the same machine as the browser and the CLI. The cases with a person, the live page, an agent or the report ran with React Native only.

| Case | Result |
| --- | --- |
| A good update, then a second check that replaces the open session | `healthy`, then `rolled_back`, on both frameworks |
| What an app, the emulator's user and a third user can reach while a session is open | None of 11 addresses: other slots, Docker's gateway, private networks, cloud metadata |
| Processes in the slot | None of root, none with a capability |
| What the next session finds | No file and no app of the last one |
| `torq sim stop --delete` | The evidence is gone from the disk and from the gate |
| What is in the image and the npm package | No Google file in the image, no host file in the package |
| A person drives the sim through a link, and another watches | A tap reached the picture in 113 to 153 ms |
| The live page in Chrome | First picture after 0.3 to 0.7 s; the same page in a phone's size after 0.3 s |
| An agent drives the sim through agent-device, and a person takes over | The person drove 5.2 to 5.4 s after taking over from a running text entry or gesture |
| A session's report | It holds the check and 3 videos that play |
| The whole slot is killed during a check | `inconclusive`, `sim_died`; the next check is `healthy` |
| The emulator is killed during a check | `inconclusive`, `sim_died`; the next check is `healthy` |
| Ten sessions in a row, on each framework | 20 of 20 `healthy`, 82 to 126 s each. The gate used 31 to 45 MB and the slot 4.6 GB of its 6 GB at most, and the slot wrote nothing to its own disk |

The image of the `image` workflow, built without a push: run [51083651268](https://github.com/VanitasCaesar1/torq/actions/runs/51083651268), commit `78a2ef07`. It started, answered with its version and served the page.

A stolen agent token, on a Mac without an emulator: 480 requests held open through 60 session tokens left the gate at 73 MB, and 472 were refused with 429.

## Not run

| What | Why it matters |
| --- | --- |
| A viewer over a real network (S10) | The times above are from one machine. A slow connection adds its own |
| Safari on a Mac and Chrome on an Android phone, by hand | The page's tests run in Chromium and WebKit, at a phone's size, not on a phone |
| The phone's own keyboard on the live page | Same |
| `torq sim check` on a phone over USB (CUJ 7) | |
| A host that ran for days | The longest ran for less than an hour |
| React Native 0.88 and Expo 58 and 59 since the first version of the check | Their sim builds worked in spike A |
