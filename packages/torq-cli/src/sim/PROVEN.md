# What has been proven about the simulators

Every row ran on a real Android emulator, on GitHub's `ubuntu-24.04` machine (x86_64 Linux, 4 CPUs, 16 GB, KVM), on 22 and 23 December 2026, unless it says otherwise. The runs are in the repository's Actions tab. The rows under "Not run" have no result yet.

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

Run [51256852575](https://github.com/VanitasCaesar1/torq/actions/runs/51256852575), commit `f19788f8`, both frameworks, each case once. CI's `sim` job runs the same cases on every change to the simulators.

| Case | Result |
| --- | --- |
| Another app is opened over a good update | React Native: `inconclusive`, `not_in_front`. NitroUI: `healthy` |
| Good, in an app that waits for the check and asks for a permission (React Native) | `healthy` |
| The build is broken before the update | `broken_before_update` |
| The native code changed since the build (React Native) | `needs_store_build` |
| Good, with every extra, and a command that finds the sim as it was | `healthy` |
| `torq publish --require-check` | Lets the checked code through and refuses other code |
| Throws on render, at 3 seconds, or after 1.5 seconds an error class of the app's own from another file | `rolled_back`, `js_error`, and the result names the line that throws, 3 of 3 on each framework |
| The update built with its source map and without, middle of 5 | React Native 9.9 and 9.5 s, NitroUI 0.35 and 0.31 s. The bytecode is the same |

## A sim host

Run [51256852575](https://github.com/VanitasCaesar1/torq/actions/runs/51256852575) of `scripts/sim-host-proof.ts`, commit `f19788f8`, both frameworks. The host ran in Docker on the same machine as the browser and the CLI. The cases with a person, the live page, an agent or the report ran with React Native only.

| Case | Result |
| --- | --- |
| A good update, then a second check that replaces the open session | `healthy`, then `rolled_back`, on both frameworks |
| An error thrown late, in another file | The CLI names its line in the source. No file on the host and no line of its log has the name of a source file |
| What an app, the emulator's user and a third user can reach while a session is open | None of 11 addresses: other slots, Docker's gateway, private networks, cloud metadata |
| Processes in the slot | None of root, none with a capability |
| What the next session finds | No file and no app of the last one |
| `torq sim stop --delete` | The evidence is gone from the disk and from the gate |
| What is in the image and the npm package | No Google file in the image, no host file in the package |
| A person drives the sim through a link, and another watches | A tap reached the picture in 102 ms |
| The live page in Chrome | First picture after 0.35 s; the same page in a phone's size after 0.12 s |
| Six texts, typed and pasted on the live page | All whole, and nothing after the hand back |
| An agent drives the sim through agent-device, and a person takes over | The person drove 5.1 and 5.2 s after taking over from a running text entry and a gesture |
| A session's report | It holds the check and 3 videos that play |

Run [51089653691](https://github.com/VanitasCaesar1/torq/actions/runs/51089653691), commit `829669c7`, had three more cases. It is red only because the script expected another number of cases; every case in it passed.

| Case | Result |
| --- | --- |
| The whole slot is killed during a check | `inconclusive`, `sim_died`; the next check is `healthy` |
| The emulator is killed during a check | `inconclusive`, `sim_died`; the next check is `healthy` |
| Ten sessions in a row, on each framework | 20 of 20 `healthy`, 82 to 126 s each. The gate used 31 to 45 MB and the slot 4.6 GB of its 6 GB at most, and the slot wrote nothing to its own disk |

A sim that goes offline and back: 1 of 36 new sims never came online again, and none of 36 once the slot ended the second DHCP client of Google's image (run [51240626212](https://github.com/VanitasCaesar1/torq/actions/runs/51240626212), which looked at nothing else and ends red for that reason).

The image of the `image` workflow, built without a push: run [51083651268](https://github.com/VanitasCaesar1/torq/actions/runs/51083651268), commit `78a2ef07`. It started, answered with its version and served the page.

A stolen agent token, on a Mac without an emulator: 480 requests held open through 60 session tokens left the gate at 73 MB, and 472 were refused with 429.

## A sim host over a real network

The host ran in Docker on a laptop (AMD Ryzen 5 5600H, 6.2 GB of memory, Linux in WSL 2). The commands and the live page ran on a Mac, over Wi-Fi and the SSH tunnel, on 23 December 2026. The app was a React Native 0.89 app. The page ran in Playwright's WebKit. The commands were those of the docs, with an image built from the same code, because it was not published yet.

| Case | Result |
| --- | --- |
| Good updates, then broken ones | 10 of 10 `healthy`, 4 of 4 `rolled_back` |
| A tap on a still screen shows in the page | Median 134 and 137 ms, 9 of 10 within 264 and 550 ms |
| A tap on a moving screen shows in the page | Median 174 and 185 ms, 9 of 10 within 272 and 239 ms |
| A tap on a list that scrolls shows in the page | Median 131 and 161 ms, 9 of 10 within 232 and 821 ms. The slow taps came with stalls of the Wi-Fi |
| A tap on a moving screen without the network, right after a check and some minutes later (the day before) | 9 of 10 within 220 and 155 ms, 40 taps each |
| Accents, Hindi, emoji, 62 fast letters, 40 lines, and 3,000 characters with Enter, typed and pasted into a native field and a web view | 36 of 36 whole |
| A paste of 60,000 characters with Enter | The app got the first 20,098 and no Enter, and the page said so, 4 of 4 |
| Hand back in the middle of a paste | 44 of 44 times a correct beginning, and nothing after it |
| A person takes over from an agent that types | The person drove after 5.3 s. The agent went on after the hand back |
| An agent takes a screenshot | It failed, and worked after the fix, on the same host |
| The `ssh` of the tunnel is killed | The same address answered again after 0.5 to 1.9 s, 5 of 5 |
| The network is away for 30 s, with the page open | The page connected again at the same address |
| The network is away for 30 s during a check | `healthy` |
| Two checks at once | One ran. The other said that the host was busy, and one with `--wait` ran after it |
| Five people watch (the day before) | The gate took 1.4% of one CPU and 93 MB |
| The reports | They open, and all 5 videos play |
| The host is removed as the docs say | No container, image, volume or network is left |

## Not run

| What | Why it matters |
| --- | --- |
| A viewer far away, with 50 ms of delay or more (S10) | The numbers over Wi-Fi are from one home |
| A rented server, or one with an Intel CPU | The host ran on GitHub's machines and on one laptop |
| Safari on a Mac and Chrome on an Android phone, by hand | The page's tests run in Chromium and WebKit, at a phone's size, not on a phone |
| The phone's own keyboard on the live page | Same |
| `torq sim check` on a phone over USB (CUJ 7) | |
| A host with its own domain (`--domain`), a link shared from it, and an agent's token on a second machine | The host on the laptop was reached over SSH |
| A NitroUI app on the laptop's host | NitroUI ran on the host on GitHub's machines |
| The internet of the host fails while a sim starts, and the sim then goes offline and back | When this was forced, the sim stayed without a network until its session ended |
| A host that ran for days | The longest ran for some hours |
| React Native 0.88 and Expo 58 and 59 since the first version of the check | Their sim builds worked in spike A |
