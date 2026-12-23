# The sim host: live Android sims on your own server

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Approved by the owner on 2026-12-22 (A4 of [simulators.md](simulators.md)), with the look of the live
    page.
*   **Version:** r5
*   **Revision log:**
    *   r1 (2026-12-22): first draft.
    *   r2 (2026-12-22): applies a review by two reviewers. A slot that was used can't be taken for a new one. An
        agent can't end a person's view. Commands of agents pass only when they are on a list. Take-over no longer
        needs agent-device's own switch. One request starts a session. A slot that is starting is waited for. The
        limit on wrong tokens is gone.
    *   r3 to r5 (2026-12-22): apply eight more reviews and spike B's results. Agents are refused until a check is
        over. Take-over ends the agent's program, because cancelling its request does not stop it. A new check of the
        same token replaces its kept session. Left out of the first release: several sims on one host, a waiting line,
        and asking the person who drives.
*   **Date:** 2026-12-22
*   **Extends:** [simulators.md](simulators.md). That document decides what the host is, whom it trusts and what it
    promises. This one adds how it is built. "Changes to simulators.md" lists what this one changed there.

--------------------------------------------------------------------------------

## The Problem

A person without a fast computer or an Android phone can't see an update run before it ships, and neither can the
agent that wrote it. The host gives both of them a real Android screen in the browser, on a server of the developer's.

## Overview

The host is a folder with a Docker compose file that runs on the developer's own Linux machine. One container, the
**gate**, is the only thing people and agents talk to. Each **slot** is a container that runs one Android emulator and
does the work of a check. Both come from one image, `torq-sim`.

This document covers pull requests 8 to 11 of simulators.md: the gate and the slots, the live video and control, the
live page, and agents.

Terms of simulators.md, in short:

*   **Sim:** the Android device; here always an emulator. **Sim build:** a Release APK of the app that trusts only a
    throwaway key.
*   **Check:** one run of `torq sim check`. It installs the sim build, publishes the update to a Torq server inside
    the slot, opens the app and watches (step 4) until the update is healthy or fails. Nothing else may touch the sim
    then. `--also` adds screenshots in other looks, an offline start, or a broken update that must roll back
    (`safety-net`). The result is a `SimResult`.
*   **Session:** one use of a slot. **Evidence:** its result, report, video, screenshots and logs.
*   **agent-device:** an open-source tool that lets an agent read and drive a phone's screen. **scrcpy:** one that
    streams it.
*   **Spike A** measured the check on GitHub's machines: a good update was healthy 200 times out of 200. **Spike B**
    tried the parts of this document on the same machines, as far as they allow. What still has to run on the machine
    of simulators.md's Q2: S10 over a real connection. S11, several slots at once, is for a later release. The results
    of both spikes are in simulators.md under "Spikes".

A host is reached in one of two ways. An **SSH host** has no open port: every command opens an SSH tunnel to it. An
**HTTPS host** has an address of its own, from `--domain` (Torq adds Caddy) or `--origin` (the server already has a
proxy). Only an HTTPS host has links that other people can open.

Setting one up is five steps: `torq sim-host init` writes the folder; copy it to the server; `docker compose run --rm
sdk` there downloads Google's emulator; `docker compose up -d`; `torq sim-host add vps user@server` saves the address
and a token. Then `torq sim check --host vps`.

New here:

*   **Tape:** the list of what happened in a session, with times: the check's steps, what the agent and people did,
    and who was driving.
*   **View:** one browser that entered a session's page through a link. It is a watcher's or a person's.
*   **Changing command:** a command of an agent that does something to the sim, as opposed to reading it.

## Goals

These make simulators.md's goals 8, 9 and 10 testable. Its goal 12 is met by the compose file, which puts the gate's
port on `127.0.0.1` only.

1.  **The person's tap shows quickly.** On a connection with 50 ms of delay, 9 of 10 taps show their effect in the
    browser within 300 ms, also while something on the screen moves ("Drawing").
2.  **A new viewer sees a picture within 1 second** of opening the page, whether or not the sim's screen is moving.
3.  **Take-over is real.** After the page says "You are driving", nothing the agent started still touches the sim, and
    nothing an agent with an `agent` token can do ends the person's turn.
4.  **Watching costs the check nothing.** Viewers don't slow the app: the sim encodes one stream for all of them, at
    most 10 watchers for each session, and during a check it is the encoder that spike A tested.
5.  **An app in a slot reaches the public internet and nothing private:** not the gate, another slot, the machine's
    own network, or a cloud provider's metadata address, and in its own slot only the Torq server of the check,
    through `adb reverse`. For the machine's own public address this holds once `SIM_BLOCK` names it ("The firewall").
6.  **A session leaves nothing behind** for the next one on the same slot.
7.  **Checking again just works.** An agent that fixes its code and checks again is not told that the host is busy
    with its own last session, or that the sim is still starting.

## Non-Goals

*   **Several sims on one host, in this release.** A booting sim can slow the one beside it and fail a good update,
    and S11, which measures that, needs a bigger machine than spike B had. The gate, the networks and the secrets are
    built for more than one slot, so adding them later changes no address or format.
*   A line of waiting sessions, a queue across machines, or a public service.
*   Sound, the camera, and sending files to the sim.
*   Installing other apps in a session. A session has one app: the sim build it was started with.
*   Accounts. Tokens and links are all there is.
*   A gate that survives being broken into. It holds no credential of the developer's, which is the limit on the
    damage.

## Changes to simulators.md

Found while writing this and in spike B. Version r5 of simulators.md has these edits.

| Section | Says | Becomes | Why |
|---|---|---|---|
| Goals, 10 | The first picture shows within 3 seconds of a claim | Within 3 seconds of a claim that gets a `ready` slot | A claim can now get a slot that is still starting |
| Life of a slot | The slot "asks the gate whether it may boot" | It boots as soon as the gate has connected to it | With one slot there is nobody to wait for |
| Session states | `ready` → `checking` → `open` → `ended` | A session is `starting`, `checking`, `open` or `ended`; a slot is `off`, `booting`, `ready` or `busy` | A claim can get a slot whose Android is not up yet |
| Session states | A claim with no free slot is refused | It is refused only when every slot is in use. A slot that is starting is waited for | With one sim, a second check right after the first would be refused |
| Session states | A new check is refused while a session holds the slot | A token's own `open` session makes room for its next check, unless a person drives | With one sim, a check with `--keep` would block the next one |
| `init --sims <n>`, sims that don't disturb each other | Several slots, with rules for booting and step 4 | One slot; `init` has no `--sims` until S11 has passed | The rules are only needed for more than one, and nobody has measured whether they are enough |
| Who is in control | A running command gets 5 seconds, then it is stopped | Then agent-device is ended. The agent can't read either until the person hands back and it opens the app again | S9: cancelling the request does not stop what it started |
| Who is in control | An agent gets control by its first command | By its first command that changes something | Reading takes nothing from anybody |
| Who is in control | Another person can take it after a prompt | They are told "Someone else is driving" | Control comes back by itself soon enough, and the prompt has many ways to go wrong |
| Access, links | `torq sim open`'s link lasts 60 seconds | 10 minutes, still for one use, and it is printed | A phone can only be used if the link can get there |
| Who is in control | Handing back after 10 seconds without the page | 10 to 15 seconds | The gate looks every 5 seconds |
| Results | Causes of `inconclusive` | One more: `stopped`, for a check whose session was ended before it had a result | It is not a fault of the sim. Such a result has `sim` null and no `attempts` |
| The live page | The person can change the network to "normal, slow, offline" | "normal, offline" in the first release | Slow needs the emulator's console, which has its own token and port. `adb` can do offline |
| The live page | A state "waiting for a sim" | Removed | A session exists only once it has the slot |
| Keeping a hostile app in, network | The IPv4 and IPv6 ranges of `guard.ts` are refused | Those for IPv4, and all of IPv6 | Docker's networks have no IPv6 unless asked, and its rules are easy to get wrong |
| Keeping a hostile app in, evidence | More than 500 MB for one session is deleted, oldest first | At 2 GB the session ends | Deleting the start of a session deletes its check, and going on without a recording would hide what an agent does |
| Access, SSH | The tunnel lasts as long as the command | `open`, `agent` and `check --keep` leave one tunnel for each host behind until their sessions have ended | The page and the agent need it after the command returned |
| Who is in control | Commands are refused with `person_in_control` | agent-device's own code `DEVICE_IN_USE`, with `person_in_control` in the message | Its client understands that code |
| Access, links | A person's page ends with the session | It can open the report for 24 hours more | The page says "Open the report" when the session ends |

## How it fits together

```text
 gate container                                    slot container (one per sim)
┌──────────────────────────────────────┐          ┌──────────────────────────────────────────┐
│ torq-sim gate (Bun, uid 2000)        │          │ start.sh (root, a few seconds)           │
│                                      │          │   wipe, firewall, drop rights            │
│  HTTP + WebSocket on 7788            │          │                                          │
│   /            the page              │  HTTP +  │ torq-sim slot (Bun, uid 2002 "box")      │
│   /v1/…        the API               │  one     │   HTTP + WebSocket on 7789, its secret   │
│   /v1/sessions/:id/agent-device/…  ──┼─────────►│   check (sim/check.ts)                   │
│                                      │  Web-    │   local Torq server on 127.0.0.1         │
│  sessions, control, tape             │  Socket  │   scrcpy: video out, input in            │
│  relay: one stream in, many out      │◄────────►│   agent-device daemon (Node), after      │
│  recorder: MP4                       │          │     the check                            │
│  evidence/<session>/                 │          │   adb server on a socket file            │
│  gate.db (SQLite)                    │          │                                          │
└──────────────────────────────────────┘          │ emulator (uid 2001 "emu")                │
   volume: gate                                   └──────────────────────────────────────────┘
                                                     volumes: its own data (wiped), sdk (read-only)
```

*   The gate calls the slot, never the other way round. The slot listens on its private Docker network, answers only
    to the secret it shares with the gate, and calls nobody. Only the emulator reaches out, and only to public
    addresses.
*   Each slot has its own Docker network with only the gate on it. Two slots have no path to each other.
*   The gate treats everything a slot sends as coming from a stranger: sizes and counts are limited, file names come
    from a fixed list, text is masked again, and the result is parsed field by field before it is stored.

### Decisions

| # | Decision | Why |
|---|---|---|
| H1 | The gate opens the connections. Nothing in the slot may open one to the gate, a slot or a private address | An app that breaks out of the emulator into the slot can reach what the app could reach before, public addresses, and still not the gate, another slot or the private network |
| H2 | One WebSocket per slot carries everything that flows: video, input, steps, log | One thing to watch: if it closes, a session that has begun on it is over. HTTP is used for files, the start order, single screenshots and agent-device |
| H3 | A slot runs one session and then exits; Docker starts it again | The simplest clean slate: no process of the last session is left. Spike S7 tried the restart |
| H4 | The gate records and writes the report, not the slot | The video is on the gate's disk as it arrives, so it survives a slot that dies |
| H5 | One scrcpy stream at a time. It runs at the check's settings during a check, and is started again at the live settings when the session opens | The check keeps the encoder spike A tested; people get twice the pictures a second. The change costs about a second with no new picture |
| H6 | An agent's command passes only when it is on the gate's list, which says whether it reads or changes | A new or overlooked command of agent-device is refused until somebody has looked at it |
| H7 | Uploads are stored by their SHA-256 and kept for a day | An agent that checks ten changes sends the 60 MB APK once |
| H8 | The tape is a list of marks and holds no pictures. The page makes the small pictures itself, from what it already shows | The gate decodes no video, so it needs no codec and little CPU |
| H9 | The page is a second build in `packages/torq-dashboard`, in its own output folder | It shares the console's components and adds no byte to the console |

## A session

```text
  POST /v1/sessions
     │ the slot is `ready` or `booting`           it has a session: 409 busy, or that one makes room (below)
     ▼
  starting ──── `torq sim open`: no check ────► open ──► ended
     │                                           ▲         ▲
     ▼                                           │         │
  checking ──── has a result, --keep ────────────┘         │
     └───────── has a result, no --keep ───────────────────┘
```

| State | Means | Ends when |
|---|---|---|
| `starting` | It has a slot. Android may still be starting, files are copied to the slot, the app is installed | The check begins, or the app is open. After 10 minutes: `ended` |
| `checking` | The check's steps run. Nobody can touch the sim | The check has a result |
| `open` | The sim can be used | See the limits below |
| `ended` | The sim is gone. The evidence stays | Its evidence is deleted |

**Limits:**

| Setting | Default | Ends the session when |
|---|---|---|
| `SIM_IDLE_MINUTES` | 30 | There was no viewer, no input and no agent command for this long, in `open` |
| `SIM_MAX_MINUTES` | 120 | This long after it got its slot, in any state |

`Session.result` is set, and the session opens or ends, only when every file of the check is finished, so the command
never downloads half a video.

The page shows the time left from 5 minutes before either limit. `endedBy` keeps why a session ended:

| `endedBy` | When | A check without a result becomes |
|---|---|---|
| `finished` | The check has its result, without `--keep`. Also when its sim died after the result | |
| `stopped` | A person or the agent ended it | `inconclusive`, `stopped` |
| `idle`, `too_long` | A limit | `inconclusive`, `stopped` |
| `revoked` | Its token was revoked. One that only expired lets its sessions run out | `inconclusive`, `stopped` |
| `failed` | The slot's work ended with an error, such as an app without a screen to open. Also when less than 512 MB is free on the gate's disk. `Session` has its message | No result. The command prints the message and exits 1, as it does without a host |
| `replaced` | The same token started another session | |
| `not_started` | `starting` took 10 minutes, or the slot turned `off` before it took the first file | `inconclusive`, `sim_died` |
| `slot_died` | The slot's connection closed, or a take-over did not finish | `inconclusive`, `sim_died` |
| `gate_restarted` | The gate was started again | `inconclusive`, `sim_died` |

**A session that ends** is told to everybody even when the disk takes no write. The gate writes `session.json` first
and the database after it, `ended_at` last, and tries again each second until both are written. A gate that was killed
in between finds the end in `session.json`.

For such a check the gate makes the `SimResult`: `id` is the session's, `update` and `build` come from the order,
`sim` is null, `attempts`, `extras` and `files` are empty, all `timings` are null, and `steps` are the ones it
received. `text.ts` gains a sentence for `stopped`: "The session was ended before the update had a result." For every
check on a host the gate fills in `session`.

**A slot** is one of four things to the gate:

| State | Means |
|---|---|
| `booting` | It is starting. Also a slot whose connection closed less than 3 minutes ago, because Docker is starting it again: this is what a second check right after the first one meets |
| `ready` | Android is up, and nobody has it |
| `busy` | It has a session |
| `off` | It can't be used, with the reason: `no_answer` for 3 minutes, `no_sdk` or `broken` |

A claim gets the slot when it is `ready`, or when it is `booting` and nobody has claimed it; the session is then
`starting`. When it is `off`, the answer is 503 `no_sim` with the reason.

When the slot is `busy` with an `open` session that the same token started, and no person drives, the gate ends that
session as `replaced` and the new one is `starting`. It does so only after the order has passed every other check, so
a refused order never ends a session. The command says which session it ended, and its evidence stays. People who
watched it need the new link. A session belongs to one start of the slot from the moment the gate sends that start the
first file. Until then a closed connection leaves the session `starting`; if the slot turns `off`, the session ends as
`not_started`. A slot whose session has ended counts as `booting` at once, before its connection closes.

In every other case the answer to a claim is 409 `busy` with `freeAt`, and `--wait <minutes>` makes the CLI ask again
every 10 seconds, as simulators.md has it. It does the same after a 429 `too_many` (the limits on requests and on
starts), and without `--wait` that one is the end. `freeAt` is when a busy session reaches `SIM_MAX_MINUTES`, the first of
them: the idle limit moves while a session is used, so it says nothing "at the latest".

**An `agent` token starts 30 sessions in an hour at most.** Each round of a claim and a stop can leave evidence, and
`SIM_KEEP_GB` drops the oldest of all, so a loop would push out what others did. The 31st claim is answered 429
`too_many` with the minutes until the next one. The count is taken from the sessions in the database, so it holds over
a restart. It is checked before the slot, so a refused order ends no session.

The gate tries the address of each slot without a connection every second. A slot whose last four starts ended by
themselves before `ready` is `broken` until one gets there, and `torq sim doctor --host` shows the last lines it sent.
A start that the gate ended does not count. A slot also ends its start when Android is not up 5 minutes after its
emulator started. One whose wipe or firewall fails never connects, so it is `no_answer`, and `doctor` prints the
`docker compose logs` command that shows why.

**A used slot is not used again.** Three things see to it, as long as nobody has taken over the slot's `box` user (see
"Risks & Mitigations"):

1.  Every start of a slot's container makes a random id, which it sends in `hello`. The gate writes down the id with
    the session and gives no second session to it.
2.  A slot that has taken a file or a `start` ends itself the moment its connection to the gate closes, for whatever
    reason. One that has not been used waits for the gate to come back.
3.  The next start wipes `/data/emu`, `/data/box` and `/data/share`, and exits unless all three are empty.

**The machine** needs 4 CPUs, and should have 10 GB of memory, of which the slot may use 6 and the gate 1. With less,
`doctor` warns that a sim may be slow or be ended for lack of memory, and exits 0. Below 5.5 GB it refuses: a check on a
6.2 GB host took 4.7 to 4.8 GB in its slot, and the gate and the system need the rest. A slot starts Android as soon as the gate has connected to it.

## Access

### Tokens

A token is `torq_sim_` and 32 random bytes in base64url. The gate stores its SHA-256. Its name is unique, also among
revoked ones: `add` uses `<user>@<machine>`, and `token` `person-1` or `agent-1` and so on, with a number added when
the name is taken. `torq sim-host token <host> --list` lists them.

| Kind | Made by | Good for |
|---|---|---|
| `person` | `torq sim-host add` or `token`, over SSH | Every route, for every session |
| `agent` | `torq sim-host token --agent`, over SSH | Its own sessions: the column under "The gate's API" |
| `session` | `POST /v1/sessions/:id/agent` | Only `/v1/sessions/:id/agent-device/*` of that session, until it ends |

They are sent as `Authorization: Bearer`. agent-device sends the same header.

The CLI's masker (`ship/redact.ts`) learns the prefix, so a token in a log or an error is `***`. Two commands exist to
show one: `torq sim-host token` and `torq sim agent`. They print it through a separate function, `ctx.outSecret`,
which leaves that one value unmasked. Nothing else calls it, and a test holds the list of callers.

### Links and views

`https://sims.example.com/s/7f3k#w.<43 characters>`

*   `w` links watch: many uses, until the session ends, `--for` passes or they are revoked. A session has 10 watchers
    at most; the page tells the next one "10 people are watching already". They are counted by view, so a page that
    reconnects is not counted twice, and a person's view is never refused for this. `Session.watchers` counts the same
    views. Each `w` link makes 500 views at most, so who uses one up does not keep others out of a new one. A person's
    link does not count towards it.
*   A person who opens a `w` link in the browser that has their own view keeps that view: they are trying the link.
*   `p` links are the one `torq sim open` makes and prints: one use, 10 minutes, a person's view. On an HTTPS host it
    also works on a phone. `torq sim open vps/7f3k` makes one for a session that is already running, an agent's too,
    which is how a person gets to **Take over**.

The page reads the part after `#`, removes it from the address bar with `history.replaceState`, and sends it to `POST
/v1/enter`. The answer sets the view's cookie: `__Host-torq-sim-7f3k` over HTTPS, `torq-sim-7f3k` on localhost, with
`HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`, and `Secure` over HTTPS. It holds 32 random bytes; the gate
stores their SHA-256.

A view belongs to one session. A watcher's ends with the session. A person's can still open the report for 24 hours
after the end. On an SSH host that works while a tunnel is open; after that, `torq sim files` downloads it.

Links, views, `session` tokens and a report's address remember the token they came from. When that one is revoked
or has expired, they end too. Revoking a token also ends its sessions. The gate looks again at every open connection
with each ping, so a revoked token's page closes within 15 seconds.

Browsers don't separate cookies by port. On an SSH host, another program on the developer's own machine that they open
in the same browser therefore receives a view's cookie, and could use the tunnel with it while the view lasts. Such a
program already runs as the developer, who has the token itself on disk, so this is accepted.

### Every request

In this order. The first that fails ends the request.

1.  **`Host`** is `localhost`, `127.0.0.1` or `[::1]` with any port, or the host of `SIM_ORIGIN`. Otherwise 421. This
    stops a web page from reaching the gate under a name of its own.
2.  **`Origin`**, when present, is the page's own: `SIM_ORIGIN` when `Host` is its host, and otherwise `http://` with
    the same host and port as `Host`. A request that is allowed in by a cookie must have one when it changes something
    or opens a WebSocket. One with a token in its header needs none, so the CLI sends none. Otherwise 403.
3.  **Who**: a token or a view that is known and has not ended. Otherwise 401. Four things ask for neither: the page's
    own files, `/v1/health`, `POST /v1/enter` with a link's secret, and a report's address, which is a secret itself.
4.  **May they**: the table under "The gate's API". An agent asking for another's session gets 404, not 403, so it
    can't learn which exist.

There is no limit on wrong tokens. All secrets are 32 random bytes, so guessing is hopeless, and over SSH everyone
comes from one address: a limit would let one agent with an old token lock out the owner.

A browser can't read why a WebSocket was refused. So the gate accepts the page's connection first and then closes it
with a code: 4401 (the view has ended, or there never was one), 4404 (the session was deleted), 4408 (10 watchers
already, or more than 3 connections of one view), 4409 (a newer version of the page is needed: the page sends its
`protocol` as `?v=1`). The page stops trying after any of them. A session that has ended closes with 1000, after its
last `session` message.

## Who is in control

The gate holds this per session:

```ts
type Control =
  | { by: 'nobody' }
  | { by: 'agent' }                                                // the session token's holder
  | { by: 'person'; view: string; turn: number; stopping: boolean }  // stopping: the agent is still being ended
```

| Event | From | To |
|---|---|---|
| The session becomes `open` | | `nobody` |
| An agent command that changes something | `nobody` | `agent`, and it runs |
| The same | `person` | No change. It is refused |
| No agent command for 60 seconds, and none running | `agent` | `nobody` |
| **Take over** | `nobody`, `agent` | `person`, `stopping` until the steps below are done |
| **Take over** by a second person | `person` | No change. They are told "Someone else is driving" |
| **Hand back**, 2 minutes without input, or their page is gone (below) | `person` | `nobody`. The gate sends `free-agent`: the slot lifts every finger and stops refusing |

Before `open` there is no control: **Take over** and every agent command, reading ones too, are refused with
`not_open`. During a check the page says "Checking. The sim is locked until the update has a result."

While a person drives, the gate pings their page every 5 seconds. When nothing came from it for 15 seconds, control
returns, which is 10 to 15 seconds after a connection is lost. A page that reconnects sooner keeps it.

The view that drives may end the session. Everybody else who tries gets 409 `person_in_control`. A `person` token can
still end it with `?force=1` (`torq sim stop --force`), an `agent` token can't. This matters when an agent works in a
checkout that has the person's own token, as it does on the developer's own computer: it won't end the person's turn
by accident, but it could on purpose. Revoking links ends only `w` links and the views made from them, never a
person's view.

**Take over, step by step**, the same when no agent is running, which takes one round trip:

1.  The gate refuses every new changing command, and gives the turn a number.
2.  It tells the slot: `stop-agent`, with the number. The slot refuses them too, in front of the daemon, so one that
    was on its way does not slip through. Gate and slot are one program with one list of commands.
3.  A changing command that is running gets 5 seconds to finish. The slot knows of it, because every command passes
    through it. Reads go on.
4.  If it has not ended by then, the slot ends the daemon with everything it started, reads included, and stops
    agent-device's helper apps on the sim. It does the same when nothing runs but something may still move: a command
    whose caller gave up, or one whose daemon died under it. Cancelling the request is not enough: in
    S9 a scroll then went on for 9 seconds, and typing for more than 12. Ending the daemon stopped both within 0.3
    seconds. A request that was running, and one that comes before the next step is done, gets the refusal below,
    never a broken connection.
5.  When the agent has used the sim, the slot puts the normal keyboard back, ended daemon or not: the one that
    agent-device sets for its typing is not one a person can type on. The agent's next `open` sets it again. All that
    step 4 and this one run on the sim runs at once, so a slow sim costs one limit of 5 seconds. If the keyboard alone
    can't be put back beside a daemon that was left running, the slot logs it and goes on.
6.  The slot lifts every finger that is still down and says `stopped`, with the number. The gate ignores another
    number. It clears `stopping`, the page says "You are driving", and only from here does the gate pass the person's
    input on. A list that the agent had flung may still glide for a second or two; that is Android's own motion.

The slot starts a new daemon at once, which takes 2 to 3 seconds and touches nothing on the sim until it gets a
command. It has forgotten the agent's session, so the agent has to `open` the app again; the refusal says so.

If `stopped` does not come within 20 seconds, the session ends with `slot_died`: nobody can say what still moves.
Handing back during these steps lets them finish first.

**The list of commands.** Every agent-device command that passes is on it, with its subcommands, marked as reading or
changing. Options that name a file on the host (`out`, `saveScript`) or shut the sim down (`shutdown`) are refused,
with one exception: agent-device's client always asks for a screenshot under a name in `/tmp` that it makes itself,
and the gate lets through exactly such a name. The names of the caller's own files (`meta.clientArtifactPaths`) pass,
because the daemon only repeats them in its answer; the files come through `/artifacts`. Any other command is refused
at all times, with "This host does not allow <command>".

| | Commands |
|---|---|
| Read | `snapshot`, `screenshot` (without demo mode: `screenshotNoStabilize` only as true, `screenshotNormalizeStatusBar` only as false: otherwise both change the sim), `get`, `is`, `find` with `exists`, `list`, `wait`, `get text` or `get attrs`, `wait`, `diff`, `appstate`, `apps`, `doctor`, `logs` to read, `devices`, `capabilities`, `session_list`, `artifacts`, `lease_heartbeat` |
| Change | `open` for the session's app, also with an address (a deep link), and `close`, `press`, `click`, `longpress`, `swipe`, `scroll`, `gesture`, `type`, `fill`, `focus`, `back`, `home`, `app-switcher`, `orientation`, `keyboard`, `alert`, `find` with any other action or none, which clicks, `settings` for the names the page has, `lease_allocate`, `lease_release`, `logs` to start, stop, clear or mark (one text of 200 characters at most: it writes to the host's disk) |
| Refused | `install`, `boot` and all that installs or removes apps or starts or stops the sim; `record` and `trace`, because the gate records already and a second encoder slows the sim; `batch`, `replay` and `test`, which hide other commands; `clipboard`, `push`, `events`, `network`, `perf`, until somebody needs them; uploads; and everything new |

`open` always names the app: an address alone could be taken by any app of the sim. An address whose host is the sim
or the slot itself (`localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`, however written) is refused, because agent-device
forwards such a port of the sim to the slot, past the walls.

Pull request 11 fixes the list against the pinned 0.22.8; a test fails when that version has a command the list does
not name, or an option nobody has looked at. The refusal during a person's turn is agent-device's own answer, so its
client and any instructions written for it understand it. The gate sends it itself, with status 423, in the envelope
of agent-device's calls:

```json
{ "jsonrpc": "2.0", "id": 7, "error": { "code": -32000, "message": "…", "data": { "code": "DEVICE_IN_USE",
  "message": "A person is driving this sim (person_in_control). Reading still works. Try again in 30 seconds, and open the app again before you type.",
  "details": { "reason": "human_control_active" } } } }
```

`not_open` and "does not allow" use the same envelope, with their own codes. After step 4 has ended the daemon,
reading does not work either, because the agent's session went with it. Until the person hands back every command then
gets: "A person is driving this sim (person_in_control). When they are done, open the app again and take a new
snapshot."

## The gate's API

JSON unless it says otherwise. An error is `{ "error": { "code": "busy", "message": "…" } }`. "Own" means sessions the
token started. A `person` token may use every route, for every session. It can't drive the sim: only a person's view
sends input. A person's view may do what its column says, for its own session only.

| Route | Agent token | Watcher's view | Person's view | Answer |
|---|---|---|---|---|
| `GET /v1/health` | yes | yes | yes | `{ protocol: 1, version }`. Needs no token or view |
| `GET /v1/host` | yes | no | no | Slots with state and reason, CPUs, memory, disk, emulator version, origin, and `tokenKind`, `person` or `agent`, of the token that asked |
| `PUT /v1/files/:sha256` | yes | no | no | The body is stored if its SHA-256 is right. 204; 507 `disk_full` |
| `HEAD /v1/files/:sha256` | yes | no | no | 204 when this token stored it before, else 404 |
| `POST /v1/sessions` | yes | no | no | The start order, below → 201 `{ session, replaced }`, `replaced` being the id of the session that made room, or null; 409 `busy` with `freeAt`; 429 `too_many`; 503 `no_sim` with the reason; 507 `disk_full` |
| `GET /v1/sessions` | own | no | no | `Session[]`, newest first |
| `GET /v1/sessions/:id` | own | yes | yes | `Session` |
| `GET /v1/sessions/:id/live` | own, reading only | yes, reading only | yes, with input | WebSocket: "The live connection" |
| `GET /v1/sessions/:id/files` | own | no | no | Names and sizes of the evidence, and for a finished video `startedAt`, `offsetMs` and `seconds` |
| `GET /v1/sessions/:id/files/*` | own | no | no | One file, with `Range` |
| `GET /v1/sessions/:id/shots/:name` | own | yes | yes | A screenshot of the check, for the tape |
| `GET /v1/sessions/:id/picture` | own | yes | yes | The screen as a PNG, at most one second old. During a check the newest of its own screenshots, because nothing may touch the sim then |
| `POST /v1/sessions/:id/report` | own | no | yes | `{ url }`: "Evidence". 409 until the session has ended, 404 when it has no report |
| `POST /v1/sessions/:id/links` | own, `w` only | no | yes, `w` only | `{ for?, kind }` → `{ url }` |
| `DELETE /v1/sessions/:id/links` | own | no | yes | Ends the `w` links and the views made from them, never a person's |
| `POST /v1/sessions/:id/agent` | own | no | no | `{ token, baseUrl, session, applicationId, version }` |
| `ANY /v1/sessions/:id/agent-device/*` | own | no | no | agent-device. Also with a `session` token. Never with a cookie |
| `DELETE /v1/sessions/:id` | own, unless a person drives | no | yes | Ends it. `?force=1` while a person drives. `?evidence=1` also deletes the evidence, with a `person` token only |
| `POST /v1/enter` | | | | `{ session, secret }` → the view's cookie and `Session` |

```ts
interface Session {
  id: string                    // four characters without look-alikes, unique among sessions with evidence
  host: string                  // SIM_NAME, 'vps'
  kind: 'check' | 'open'
  state: 'starting' | 'checking' | 'open' | 'ended'
  slot: string
  app: { applicationId: string; name: string; versionName: string; framework: string }   // 'React Native 0.89'
  android: string | null        // '15', once the slot has said it
  update: { releaseId: string; commit: string | null; subject: string | null; dirty: boolean } | null
  startedBy: string             // the token's name
  watchers: number
  createdAt: string
  endsAt: string | null         // the earlier of the two limits
  endedAt: string | null
  endedBy: string | null
  message: string | null        // why it `failed`
  result: SimResult | null      // simulators.md, "Evidence"
  evidenceUntil: string
  report?: false                // only on a session that ended before it got the sim
}
```

**The start order.** The CLI stores every file first, then sends this one request. Nothing holds a sim while a slow
connection sends 60 MB, and an order can't be half sent.

```ts
interface StartOrder {
  v: 1
  app: { name: string; framework: string }
  build: Omit<SimBuildInfo, 'privateKey'> & { apk: string }   // the hash of the APK
  update: PackageOrder | null                                 // null for `torq sim open`
  broken: PackageOrder | null                                 // for `--also safety-net`
  git: { commit: string | null; subject: string | null; dirty: boolean }
  nativeCode: 'same' | 'changed' | 'unknown'   // since the sim build was made; only for the report
  also: ('safety-net' | 'looks' | 'offline')[]
  video: boolean                // false: the check is not recorded. The live picture stays
  keep: boolean
}
interface PackageOrder {
  releaseId: string
  manifest: string              // the signed text
  signature: string
  bundle: string                // a hash
  // `from` as in the asset list. A `binary` file is one the APK holds, so nobody sends it.
  assets: { path: string; sha256: string; size: number; from: 'update' | 'binary' }[] | null
  frameworkId: string
  codeSha256: string
  assetsSha256: string | null
}
```

The CLI signs the update before it uploads, so the sim build's private key stays on the developer's machine. The gate
checks the order against this shape, and that this same token stored every file it names, with these sizes. When the
session's slot is `ready`, the gate copies the files over and passes the order on. Until then it sends nothing, so a
start that fails to boot does not end the session. Limits: 500 MB for the APK, 100 MB for all files of one package, 2
GB and 20,000 stored files per token, and 24 hours since a file's last use.

Bun ends a request body at 128 MB and a quiet request after 10 seconds unless told otherwise. The gate sets
`maxRequestBodySize` to 500 MB, and reads every other body with its own, smaller limit: 1 KB for `POST /v1/enter`, which
needs no token, 2 MB for the other JSON bodies and 1 MB for agent-device's. One that announces more is refused before it
is read. At most 8 bodies of one token are read at once, counted before reading, and those of a session token count as
its parent token's; a ninth is answered 429 (`too_many`, or `busy` on agent-device's routes), so slow senders can't fill
the gate's memory. Uploads of one token are counted apart, to the same 8: a file is streamed to disk, but what has
arrived and is not written yet is in memory. The CLI sends one file at a time, and with `--wait` sends a refused one
again. It sets `idleTimeout` to 255 seconds, so an upload that stalls on home Wi-Fi is not cut off, and sets
it off for agent-device's requests, which can be long and quiet.

## Between gate and slot

The gate connects to `http://<slot>:7789` with `Authorization: Bearer <the slot's secret>`.

| Route | What |
|---|---|
| `GET /socket` | The WebSocket below. The slot takes one at a time |
| `PUT /files/:sha256` | One file of the order, streamed to the slot's volume and checked |
| `POST /start` | The start order |
| `ANY /agent-device/*` | `@agent-device/proxy` inside the slot, in front of the daemon |
| `GET /picture` | `adb exec-out screencap -p` |

Text messages on the socket are JSON with a `t`. From the slot:

| `t` | Content |
|---|---|
| `hello` | `{ protocol: 1, version, boot, android, state: 'no_sdk' \| 'booting' \| 'ready', lines }`. `boot` is the random id of this start of the container. Sent first, and at each change |
| `step` | `{ at, what, detail }`, as `SimResult.steps`. At most 500 |
| `log` | `{ lines }`, at most 100 lines each, 20 MB in all |
| `result` | `{ result, crash }`: the check's `SimResult` |
| `opened` | The app is open, the first picture of the live stream is sent, and input works. A stream that sends no picture within 30 seconds counts as one that stopped, and is started again |
| `touch` | `{ x, y }`, when agent-device said where it tapped |
| `stopped` | `{ turn, daemonEnded }`: "Take over, step by step". `daemonEnded` says that step 4 was needed |
| `dropped` | `{ why }`: text of the person who drives will not reach the sim. `too_much`: more than may wait. `lost`: the video started again under it |
| `failed` | `{ message }`: the session can't go on |

From the gate:

| `t` | Content |
|---|---|
| `input` | `{ input }`: a `touch`, `scroll`, `text`, `key` or `setting` as from the page, already allowed |
| `start-agent` | `{ session }`: start agent-device's daemon for this session. Sent once, when the session is `open` and has its first `session` token or its first agent-device request |
| `stop-agent` | `{ turn }`: "Take over, step by step" |
| `free-agent` | A person has given up control |
| `end` | The session is over. The slot exits |

Binary messages from the slot start with one byte: `0x01` and `0x02` as in "The live connection", and `0x03` for a
screenshot (one byte of name length, the name, the PNG).

The gate pings the slot every 20 seconds and closes the connection after three without an answer: a slot that hangs
keeps its connection open. If the socket closes after the slot took the first file, the session ends with `slot_died`
and the slot ends itself. Before that the session stays `starting` ("A session").

The gate also closes a connection that brings more than 5,000 messages in a second, or says `hello` more than 100 times.
A real slot sends some 30 pictures a second. Wherever the gate keeps pictures in memory, one counts as 1 KB at least, so
that millions of tiny ones hit the same limits as a few large ones.

**What the slot reuses.** The check is `runCheck` from `packages/torq-cli/src/sim/check.ts`, unchanged in its steps.
What that file and `evidence.ts` need for it, all left out by a local check:

*   `CheckDeps.onStep` with `{ at, what, detail }`. Today's `log` gets one joined text.
*   `CheckDeps.onShot`, because `runCheck` takes the screenshots itself, and `CheckDeps.evidence.onLine` for the log.
*   `SimBuildInfo.privateKey` may be missing, and the masker skips it then.

`evidence.recorder: null` and `finish` exist already: the gate records, and `finish` sends the result instead of
writing the report.

With `update: null` there is no check: the slot installs the sim build with all permissions, starts the local server
with nothing on it, opens the app and sends `opened`. After a check with `--keep` the local server stays until the
session ends, because the app goes on asking it.

The slot adds input, settings and the agent's daemon. The emulator is started by `start.sh`, not by `sim/emulator.ts`,
because it must be another user's process. `torq-sim avd`, run as that user, writes the two files of `sim/sdk/avd.ts`
for the image in `/sdk`, and the emulator's flags, which come from one function in `sim/emulator.ts` with
`-dns-server` and `-feature` added.

**A slot has no Bluetooth.** `netsimd`, a program next to the emulator, emulates it, and the firewall keeps the emulator
from every other program. Left as it is, the emulator waits 8 seconds for it at each start, and Android's Bluetooth app
finds no hardware, crashes twice, and Android puts a "keeps stopping" window over the app under test. So `-feature`
turns off what `netsimd` does, and the slot disables Android's Bluetooth app (`pm disable-user`) as soon as Android's
package manager answers, before Android is up. Measured on 2026-12-22 without `netsimd`, two starts each: as it was, 2
and 3 crashes; with `svc bluetooth disable` after the start, 2 and 2; with the app disabled, none, also after airplane
mode, and Wi-Fi comes back. Torq's emulator on a developer's own machine has `netsimd` and keeps its Bluetooth.

**A slot has one DHCP client.** Google's images run a client of their own on the Wi-Fi (`dhcpclient_wifi`), beside
Android's. When it is the first to get the address, Android sets the same address anew a moment later, and the kernel
drops the routes that Android made in between. Android does not make them again, so the sim has no internet. Android then
gives up that Wi-Fi for good, and after offline and back the sim has no network at all. So the slot ends that service
(`ctl.stop`) before the Wi-Fi is up. Measured on 2026-12-23 with new sims that each went offline and back: as it was, 1 of
36 never came online; with the service ended, none of 36.

## Video

scrcpy's server 5.1 is started through `sim/scrcpy/server.ts`, which gains `control`.

| | During a check | Open |
|---|---|---|
| Longest side | 1024 | 1024 |
| Pictures a second, at most | 15 | 30 |
| Bits a second | 2 million | 4 million |
| Control socket | no | yes |
| A picture that stands alone | every 2 seconds | every 2 seconds |

The live pictures are smaller than the sim's screen (720x1520), because Android's encoder is a program on the sim's own
two CPUs. When it can't keep up, it lets pictures wait instead of leaving them out, some 15 of them, and every tap then
shows a second late. 1280 is half as much again to encode as 1024. The screenshots of a check and of a session are
whole.

Android sends a picture only when the screen changes, so when the screen stops moving, no new one may come for a long
time. A viewer who missed the last one would see an old screen until then. The gate keeps the stream's settings and
every picture since the last one that stands alone: at 30 a second and one that stands alone every 2 seconds, about
60. A new viewer gets those first. At 4 million bits a second that is 1 MB. Past 8 MB, which only a faulty slot
reaches, the gate drops them and a new viewer sees `/picture` until the next one that stands alone.

**A slow viewer** has more than 512 KB of pictures waiting. It gets no more of them until those are gone, and then the
kept pictures again from the one that stands alone, so it ends on the newest. With another 1 MB of text waiting it
gets that no more either, and a new `hello` when it has caught up. One that has read nothing for 45 seconds is
disconnected. A view has 3 connections at most and a token 20; the oldest goes. So it never slows the others or fills
the gate's memory, and the gate always reads from the slot, because scrcpy ends a stream nobody reads.

**The recording.** The gate feeds the same packets to `Mp4Writer` from `sim/record.ts`. The check's files end with the
check, so that `torq sim check --host` can download finished ones. After it, the session goes into `session/`. A new
file begins whenever the picture's size changes and at 100 MB; each is given its index when it is finished, which
needs the whole file in memory. A file also ends when 32 MB came without a picture that stands alone, because those
wait in memory, and the next one begins with the next such picture. `videos.json` lists the files with their times as
they begin and end, so a gate that was killed can finish them. A recording that fails is told on the tape and never
ends the session.

## The live connection

`GET /v1/sessions/:id/live`, for the page and for `torq sim check --host`, which leaves out the pictures with
`?pictures=0`.

Binary, to the page. Numbers are big-endian.

| First byte | Then |
|---|---|
| `0x01` settings | width u16, height u16, then SPS and PPS as Annex B |
| `0x02` picture | flags u8 (1 = stands alone), time in microseconds u64, then the picture as Annex B |

Text, to the page:

| `t` | Content |
|---|---|
| `hello` | `{ session, you: { view, may: 'watch' \| 'control' }, control, settings, marks, shots, log, now }`. First, and after every reconnect, so the page keeps no state of its own. `log` is left out for watchers |
| `session` | The `Session`, when it changes |
| `control` | `{ by, you, stopping }` |
| `setting` | `{ name, value }`: one of the sim's settings has another value now |
| `mark` | One mark of the tape |
| `log` | `{ lines }`, not for watchers |
| `touch` | `{ x, y, by }`: where a tap landed, for the ring |
| `refused` | `{ what, why }`: the `t` of the message, and `not_open`, `not_driving`, `stopping` or `someone_drives`. Also `too_much` and `lost` for text the slot dropped, only to the person who drives |
| `beat` | Nothing. It goes with every ping, which a page cannot see. A page that got nothing at all for 35 seconds, or for 12 while its person drives, takes its connection as lost and connects again |

Text, from the page. Only a person's view may send any; from a watcher's view and from tokens, the CLI's included,
they are dropped and counted, and 20 in a minute close the connection.

| `t` | Content |
|---|---|
| `touch` | `{ phase: 'down' \| 'move' \| 'up', id, x, y }`, `x` and `y` from 0 to 1 |
| `scroll` | `{ x, y, dx, dy }`, in steps of a mouse wheel (100 pixels of the browser's `deltaY`), from -16 to 16 |
| `text` | `{ text }`, at most 300 characters |
| `key` | One of `back`, `home`, `recents`, `enter`, `backspace`, `delete`, `tab`, `up`, `down`, `left`, `right` |
| `setting` | `{ name: 'night' \| 'text' \| 'rotate' \| 'network', value }` from fixed lists |
| `take`, `give` | Take over, hand back |

Over 240 input messages a second per view the gate drops `move`, and never `down` or `up`. The page sends one move per
finger and drawn frame. Every message is read by a parser that refuses unknown fields and numbers out of range. Ping
every 15 seconds, and every 5 to the person who drives; no answer to two in a row closes the connection. Every
interval is measured so that a clock that is set back holds nothing up.

The slot remembers which fingers are down and lifts them at `stop-agent`, at `free-agent` and when the video is
started again. The gate remembers them for each connection, and sends their `up` when it closes or the same view opens
a new one, whichever comes first. So nobody's next tap meets somebody else's finger.

`touch`, `scroll` and `key` go to scrcpy's control socket. So does `text`, in one of two ways. Up to 20 characters of
plain ASCII go as scrcpy's text message, which Android types key by key. Anything else is pasted: scrcpy leaves out what
it can't type (Hindi, emoji), and typing takes 70 to 200 ms a character while Android drops input that has waited 10
seconds, so a long text would lose its end. Short texts that arrive faster than they can be typed are pasted too.

The sim's clipboard is one value, and the app reads it when it gets to the paste key. So the slot pastes one text at a
time. No wait of a fixed length is right for this: on a GitHub runner an app got to the paste key after 50 ms, or after
4 seconds of typed text. So the slot sets the clipboard, waits for scrcpy's answer that it is set and 100 ms more,
presses the paste key, and asks for the clipboard with the copy key. The server presses that key and waits until the app
has handled it, which is after the paste key, and answers then. The slot waits another 600 ms before the next paste.
Both waits are for web views. A web view pastes the text before again when the paste key comes sooner than Android's
word of the new clipboard. And it reads the clipboard a little after it has handled the key, and nothing says when. So a
paste can still be lost in a web view on a very busy sim: with 4 busy programs beside it on a runner, 3 of 3,200 pastes
were read too late, and at rest none of 1,600. The next text is then there twice, the lost one is missing, and nobody is
told. A native field lost none of 200. An app that does not answer holds the next paste up for 12 seconds: Android has
dropped the paste key by then. Meanwhile texts, keys, scrolls and new touches wait in one queue, in order. Texts next to
each other become one paste, and scrolls next to each other one scroll. A finger that is down already is not held back.
The queue holds 200 entries and 20,000 characters; past that nothing more is taken until it is empty, and then no text
and no key until no piece of a long paste has come for a second, so that no later piece and no Enter follows half a
text. What waits is dropped, never sent later, when control changes hands, when the video is started again and when the
session ends. The slot's log says that something was dropped, and never what. A person who still drives is told on the
page.

The server does not send the sim's clipboard by itself (`clipboard_autosync=false`). When the slot asks for it, as
above, it passes over the text that comes back and keeps none of it: only that an answer came matters. An agent's
`clipboard` command is refused. What was pasted does stay in the sim's clipboard until something else replaces it or the
sim is gone: an app can read it, and whoever drives next can paste it.

Since Android 13 a clipboard that was set shows on the screen: in a corner for some seconds, over the app and with its
text when no keyboard is up, and as a line when the app reads it. Google's keyboard offers the text above its keys. That
would put a pasted password into the recording. Android has a mark for a clipboard that is not to be shown
(`com.android.systemui.SUPPRESS_CLIPBOARD_OVERLAY`), but scrcpy does not set it. So before a paste the slot takes the
right to read the clipboard from `com.android.systemui` and from the keyboard, and turns the line off. 3 seconds after
the last paste it puts these back, except for the keyboard, which looks at the clipboard again whenever it comes up.
What the app copies by itself at any other time is shown as on a phone.

The settings go through `adb`, with the names `sim/adb.ts` already has. An agent may change the same four through
agent-device's `settings`:

| `setting` | Values | On the sim |
|---|---|---|
| `night` | `off`, `on` | `night` is `no`, `yes` |
| `text` | `default`, `large`, `largest` | `fontScale` is 1.0, 1.5, 2.0 |
| `rotate` | `portrait`, `landscape` | `autoRotate` is 0, `rotation` is 0, 1 |
| `network` | `normal`, `offline` | `airplane` is 0, 1 |

## The tape

```ts
interface Mark {
  n: number                     // counts from 1
  at: number                    // milliseconds since the session got its slot
  kind: 'step' | 'agent' | 'person' | 'control' | 'shot'
  text: string                  // 'Healthy', 'press "See the week"', 'typed 8 characters', 'A person took over'
  tone: 'good' | 'bad' | null
}
```

Marks are written to `tape.jsonl` as they come and sent to every view. One that could not be written is written with
the next. What a person does again and again within a second is one mark, such as `Typed 8 characters`. The same
reading command again and again is one mark with a count, and after 1,000 marks for reading there are no more of
those. Everything else is always marked: after 5,000 such marks the session ends as `too_long`. So an agent can't fill
the tape to hide what it does next.

**What the agent did** comes from the request itself. The gate reads the body of each `/rpc` call (1 MB at most, after
the token in the header is checked; a token in the body is not accepted) and writes the command's name with its first
argument, masked and cut at 60 characters. For `type` and `fill` it writes no argument, only the name and the text's
length. For `open` with an address it writes only its scheme, since a deep link can hold a token.

**Small pictures.** The page keeps one small copy of its own canvas every 10 seconds and at each mark. For the time
before it connected it uses the check's screenshots. Where it has neither, the strip shows the marks alone.

## Evidence

```text
/gate/evidence/7f3k/
  session.json  tape.jsonl  app.log  crash.txt  videos.json
  check/   result.json  report.html  summary.md  video.mp4  video-2.mp4 …  shots/*.png
  session/ video-1.mp4 …  report.html
```

*   File names come from this list, or are `shots/` and one of the names in `sim/report/data.ts`. Anything else a slot
    sends is dropped and logged. `result.files` in a slot's result is thrown away and made anew from what the gate
    wrote, because the report reads the files it names.
*   A session that ends before its slot took it, with no file sent to it, ran nothing: it leaves only `session.json`,
    which has the result of a check, and no report. The session says `report: false`, so the live page offers none and
    says nothing of one. `torq sim files` still makes one on the developer's machine from what there is.
*   The gate writes `check/report.html` with the CLI's own `writeReports`, when the result arrives. When the session
    ends it writes `session/report.html`, the same page for the whole session. `torq sim files` makes both again on
    the developer's machine and never saves the host's, which a stranger could have made. In the session's report, its
    timeline is the tape instead of `result.steps`, with all videos, each at its place in time. A session without a
    result shows "No check in this session", or the message of one that `failed`, where the result would be.
*   **Opening a report in a browser.** `POST /v1/sessions/:id/report` gives an address, `/e/<32 random
    bytes>/session/report.html`, that works for one hour. The report and its videos are served below it with
    `Content-Security-Policy: sandbox allow-scripts`, so a script in it, whoever wrote it, has no origin, no cookie
    and no way to the API. A page like that sends no cookie when it loads its videos, so the secret is in the address
    instead. The session has to be over: before that, `torq sim check --host` has already downloaded the check's own
    report.
*   **The gate follows no redirect of a slot's.** A slot that was taken over could name an address that the gate can
    reach and the slot can't.
*   **What came from a slot is never a page.** Files and agent-device's answers go out with a content type the gate
    chooses, `nosniff`, and the same sandbox. Of the slot's own headers only length, range and agent-device's
    `x-agent-device-*` pass.
*   Every 10 minutes, and when a session ends, the gate deletes what is older than 7 days, then the oldest until all
    of it is under 10 GB. `SIM_KEEP_DAYS` and `SIM_KEEP_GB` change them. One session's evidence can reach 2 GB, more
    than an hour of a screen that never stands still; then the session ends as `too_long`.
*   With less than 2 GB free on its disk the gate takes no file, starts no session, and answers 507 `disk_full`. Below
    512 MB it ends the sessions that run, while there is room to write what they leave.

## The database

`/gate/gate.db`, SQLite through `bun:sqlite`, in WAL mode. Times are milliseconds. `user_version` counts migrations.

```sql
CREATE TABLE tokens (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('person','agent','session')),
  hash BLOB NOT NULL UNIQUE, session TEXT, parent INTEGER REFERENCES tokens(id), created_at INTEGER NOT NULL,
  expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER
) STRICT;
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, slot TEXT, boot TEXT UNIQUE, token INTEGER NOT NULL,
  start_order TEXT NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER, ended_at INTEGER,
  ended_by TEXT, message TEXT, result TEXT, bytes INTEGER NOT NULL
) STRICT;
CREATE TABLE links (
  hash BLOB PRIMARY KEY, session TEXT NOT NULL, opens INTEGER NOT NULL, created_by INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER
) STRICT;
CREATE TABLE views (
  id TEXT PRIMARY KEY, hash BLOB NOT NULL UNIQUE, session TEXT NOT NULL, link BLOB NOT NULL, token INTEGER NOT NULL,
  opens INTEGER NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
```

`opens` is 1 for a person's link or view and 0 for a watcher's. A single-use link is spent by one `UPDATE … WHERE
used_at IS NULL`, so two browsers can't both get it. When the gate starts, sessions that had not ended become `ended`,
`gate_restarted`, and their slots end themselves, because their connection closed. `boot` is the id a slot sent;
`UNIQUE` is what keeps a used slot from getting a second session.

## The containers

### The image

`docker/sim/Dockerfile` in `packages/torq-cli`: Ubuntu 24.04 by digest; Bun 1.4.5 copied from its official image by
digest; Node 24 from its official image, for agent-device 0.22.8, installed from a lockfile (pull request 11);
`nftables`, `util-linux`, and `unzip` for the emulator's download; the libraries the emulator needs that the base
lacks, some of which it loads only once it draws; the CLI's `dist/sim-host.js`, the scrcpy server, the local Torq
server's files and the page (pull request 10). No Google file is in it. Pull request 12 publishes it, with a check for
that (simulators.md); until then it is built from the checkout, as `sim-host-proof.ts` does in CI.

A new Docker volume takes its owner from the folder in the image. So the image has `/gate`, which belongs to the
gate's user, and `/data/emu`, `/data/box` and `/data/share`, which belong to the slot's two.

The entry takes one word: `gate`, `slot`, `avd`, `sdk`, or `token`.

### The compose file

`torq sim-host init` writes it, on `parseEnvFile` and `setEnvValues` from `src/docker.ts`.

```yaml
services:
  gate:
    image: ghcr.io/vanitascaesar1/torq-sim:${TORQ_SIM_VERSION}
    command: gate
    user: "2000"
    read_only: true
    mem_limit: 1g
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges]
    ports: ["127.0.0.1:7788:7788"]
    environment:
      SIM_NAME: ${SIM_NAME}
      SIM_SLOTS: sim-1
      SIM_SECRET_1: ${SIM_SECRET_1}
      SIM_ORIGIN: ${SIM_ORIGIN:-}
      SIM_IDLE_MINUTES: ${SIM_IDLE_MINUTES:-30}
      SIM_MAX_MINUTES: ${SIM_MAX_MINUTES:-120}
      SIM_KEEP_DAYS: ${SIM_KEEP_DAYS:-7}
      SIM_KEEP_GB: ${SIM_KEEP_GB:-10}
    volumes: [gate:/gate]
    networks: [out, sim-1]
    restart: unless-stopped
  sim-1:
    image: ghcr.io/vanitascaesar1/torq-sim:${TORQ_SIM_VERSION}
    command: slot
    read_only: true
    tmpfs: ["/tmp:size=256m"]
    devices: [/dev/kvm]
    cap_drop: [ALL]
    cap_add: [NET_ADMIN, SETUID, SETGID, SETPCAP]
    security_opt: [no-new-privileges]
    mem_limit: 6g
    cpuset: "0-3"
    pids_limit: 4096
    environment:
      SIM_SECRET: ${SIM_SECRET_1}
      SIM_DNS: ${SIM_DNS:-1.1.1.1}
      SIM_BLOCK: ${SIM_BLOCK:-}
    volumes: [sim-1-data:/data, sdk:/sdk:ro]
    networks: [sim-1]
    restart: always
  sdk:
    image: ghcr.io/vanitascaesar1/torq-sim:${TORQ_SIM_VERSION}
    command: sdk
    profiles: [setup]
    volumes: [sdk:/sdk]
networks: { out: {}, sim-1: {} }
volumes: { gate: {}, sim-1-data: {}, sdk: {} }
```

Every setting is named here, because compose uses `.env` only to fill in `${…}`. A test fails when a setting in the
docs is missing from this file. Each service also keeps its Docker logs short, so they can't fill the disk. The folder
on the server is `torq-sim`, unless `add` is told another with `--dir`.

`--domain` adds the `caddy` service that `torq deploy` uses, with ports 80 and 443, on the network `out`, in front of
`gate:7788`. Running `init` again keeps the secrets and any setting added by hand, as `torq deploy` does.

`init` ties the slot to the first 4 CPUs. On a machine with fewer, Docker refuses to start the slot and says which CPU
is missing; the docs name the minimum.

### How a slot starts

`docker/sim/start.sh`, as root with four capabilities, for a few seconds:

1.  As each of the two users, make that user's files on `/data` writable and delete them. If anything is left, exit.
2.  Load the firewall and check that its rules are there. If not, exit.
3.  As `box`: make a new `adb` key. Copy its public half to where `emu` can read it.
4.  As `emu`: `torq-sim avd`, which writes the device and the emulator's command ("Drawing"). Then, in the background,
    a shell that waits for the file `/data/share/go`, which only `box` can write, and then becomes the emulator.
5.  Become `box` and run `torq-sim slot`. No process of root is left.

`torq-sim slot` is the container's first process, so the container ends when it does. It waits for the gate, writes
the file, and watches the emulator's process with `processStart` from `sim/emulator.ts`, which knows a dead process
that nobody has collected: when that ends, the slot exits, and its closed connection is what tells the gate. What the
emulator printed is in `docker compose logs`.

Both users are started with `setpriv`: no capabilities, an empty bounding set, `no-new-privileges`, no extra group for
`box`, and only the group of `/dev/kvm` for `emu`.

`/sdk` is laid out so that the emulator does not find `adb`: `/sdk/android/{emulator,system-images}` and
`/sdk/tools/adb`. An emulator that finds one starts a second `adb` server, with a port. It also refuses an SDK folder
without a `platform-tools` folder and then looks elsewhere for one, so `emu` gets a folder of its own with links to
the two parts and an empty `platform-tools`.

While `/sdk` is empty the slot reports `no_sdk`, and `torq sim doctor --host` prints the command that fills it.

### Drawing

A server has no GPU, so the emulator draws on the CPUs that the app, Android and the video need too. With the flags of
`torq sim check` a moving screen took all four CPUs of a slot, and taps showed late or very late. A slot differs in
three settings:

*   **Mesa's llvmpipe instead of SwiftShader**, with `-gpu lavapipe` and
    `ANDROID_EMU_LAVAPIPE_GL_MODE_LLVMPIPE=1`. The app sees the same OpenGL ES 3.1. Google does not document the
    variable. An emulator that no longer knows it draws with SwiftShader again, only slower, so
    `scripts/sim-host-proof.ts` looks which one draws. Look again when the emulator's version changes.
*   **A screen that is drawn 30 times a second**, not 60 (`hw.lcd.vsync`). The live video has no more, and a check's
    has 15. An app that counts its own frames counts 30.
*   **Live pictures of 1024 pixels** ("Video").

Measured on 2026-12-22 on a Ryzen 5 5600H with 4 of its 12 threads (two cores) for the slot, an animation on the
screen and 40 taps each, from a page's connection on the server itself to the picture that shows the tap:

| | Before: middle, 9 of 10 | After | CPU, of 400% |
|---|---|---|---|
| Right after a check, while Android is still busy | 1215, 1764 ms | 153, 220 ms | 367%, then 263% |
| Some minutes later | 277, 446 ms | 120, 155 ms | 358%, then 188% |
| A list that scrolls by itself | 186, 301 ms | 113, 140 ms | 319%, then 139% |

Alone, each setting is not enough: right after a boot, 9 of 10 taps took 1950 ms at 30 a second, 1256 ms with llvmpipe,
and 1297 ms with 30 a second and 1024 pixels together. More CPUs for Android (`-cores`) made it slower, because they are
taken from the drawing. The connection's own delay comes on top.

`torq sim check` on a developer's machine keeps SwiftShader and 60 a second, with which spike A was measured.

### The firewall

`nftables`, in the slot's own network namespace, by the user id of the process that opens the connection.

| User | May open connections to |
|---|---|
| `emu` | Public IPv4 addresses only, on any port. The refused ranges are those of `packages/torq-server/src/adapters/guard.ts`, which exports them for a test. No IPv6 at all: Docker's networks have none unless asked, and the rules for it are easy to get wrong |
| `box` | `127.0.0.1` and `::1` only. Not the rest of loopback: Docker's DNS server is at `127.0.0.11`, and asks the machine's DNS for whoever asks it |
| Everything else in the slot | Nothing |

Answers on connections that others opened are allowed, which is how the gate reaches the slot and how `adb reverse`
works: `adb` opens that connection as `box`, not the app.

Spike B ran these rules against the addresses of S8, for the app, `box` and a third user. The slot sets them again
at every start.

The emulator's DNS is `SIM_DNS`, 1.1.1.1 unless set. `SIM_BLOCK` adds addresses to the refused ones. Two kinds belong
there:

*   **The machine's own public address.** To the firewall it is an address like any other, and a connection from a
    container to its own machine may never pass the provider's firewall. `init --domain` looks the domain up and
    writes its addresses into `SIM_BLOCK`. `torq sim-host add` over SSH does it for the address it connected to: it
    writes the line into the server's `.env` and runs `docker compose up -d` there. `doctor --host` warns while it is
    empty.
*   **A cloud's internal services with public addresses**, such as Azure's `168.63.129.16`.

## Agents

The slot starts agent-device's daemon as `box`, on loopback, with a token made for this session and with its update
check off, when the gate sends `start-agent`. A session nobody drives has none of its helper apps on the sim. In front
of it, inside the slot's own Bun process, runs `@agent-device/proxy` 0.22.8, which asks for a random token that the
slot alone holds. Not `authenticate`: it marks every request with a tenant, for which the daemon asks a lease that only
agent-device's command line takes, so its MCP server and its JavaScript client would be refused. A slot has one session
and one daemon, so there is no second tenant to keep apart.

For each request the gate:

1.  checks the token in the header; a cookie or a token in the body does not count;
2.  lets through only `/health`, `/rpc`, `/rpc/checked`, `/artifacts` and request diagnostics, the last for the
    session `torq-<id>` under any tenant or none, and passes them on as bytes, because they are lines of JSON;
    `/rpc/checked` is
    `/rpc` with a check of versions first, and all that follows holds for both. agent-device's own headers
    (`x-agent-device-*`) pass in both directions, except two. The token: the client sends that twice, as
    `Authorization` and as `x-agent-device-token`, and the gate removes both and puts the slot's secret there. And the
    tenant, which passes only with a request for a file: the daemon gives a screenshot to the tenant whose command made
    it and to no other, and on a command this header would ask for the lease;
3.  answers `/health` itself, in the form of the pinned version and as reachable, while the session has not ended. The
    client asks for it before every first command, and would otherwise report a lost connection where it should read
    why it was refused. A command that comes while the daemon is starting waits for it, 10 seconds at most;
4.  reads the body, 1 MB at most, and looks the token and the session up again, because either may have ended while
    a slow body came; only from here on is the request without a time limit of the server's. It refuses anything but
    one JSON-RPC object, and looks its command up in the list;
5.  refuses every command, reading ones too, unless the session is `open`, and otherwise decides as in "Who is in
    control"; the slot does the same, so its daemon can't start during a check;
6.  marks the tape, and sends the request it understood, written out again, not the bytes that came;
7.  passes a cancelled request on, ends one whose token or session ends while it runs, and returns the answer as
    "Evidence" says;
8.  lets 4 requests of a session wait at once, because each may hold a large answer. A fifth gets 429 and is told to
    try again.

One agent uses a sim at a time. The command line takes a lease, so the daemon refuses a second one with
`DEVICE_IN_USE`, and the gate puts into its message that another agent holds the sim until it runs `close`, or 5
minutes pass. The MCP server and the JavaScript client take none: two of them share one session and are not kept
apart, and one that goes away without `close` keeps the command line out until the session ends. The gate says that
too.

A request whose token is revoked ends at once, but what it started on the sim may go on, such as a long text. A person
who takes over stops it, and so does the end of the session.

`torq sim agent 7f3k` prints:

```text
The agent can use sim vps/7f3k. As things stand it ends at 16:40. Using it moves that later, up to the host's limit for one session.

  export AGENT_DEVICE_DAEMON_AUTH_TOKEN=torq_sim_…
  export AGENT_DEVICE_SESSION=torq-7f3k
  npx agent-device@0.22.8 connect proxy --daemon-base-url https://sims.example.com/v1/sessions/7f3k/agent-device
  npx agent-device@0.22.8 open in.example.tidewater --platform android
  npx agent-device@0.22.8 snapshot -i

When a command says person_in_control, a person is driving. Reading still works. Wait 30 seconds and try again; then
open the app again and take a new snapshot before you go on.
```

`--json` gives the same as fields, with an MCP entry.

## The live page

The mock-ups in [`sim-mockups/`](sim-mockups/README.md) are the layout, the words and the nine states. The page shows
how many people watch, not who: a link has no name. This section adds what a picture can't show.

*   **Build:** `packages/torq-dashboard/sim.html` and `src/sim/`, with `vite.sim.config.ts`, into `dist-sim/`. Imports
    from `@/components/ui`, `@/styles`, `logo.tsx` and `icon.tsx` only: no router, no query client, no console API.
    Its budget is 250 KB of compressed JavaScript, checked by `scripts/budget.ts`.
*   **State:** one reducer over the messages of the live connection. The picture never passes through React.
*   **Decoding:** `VideoDecoder` with `optimizeForLatency`, drawn on a canvas as each picture comes. It skips pictures
    only when a newer one that stands alone has already arrived, so it never waits for one that does not come. The
    codec string comes from the settings. When the decoder fails, the page connects again, because the gate then sends
    what a new decoder can start from. A second failure within a minute counts as no decoder.
*   **No decoder:** the page shows `GET /picture` once a second and says "This browser shows one picture a second".
    Control still works.
*   **Input:** pointer events with capture, for up to two fingers. The wheel scrolls. While a person drives and the
    sim has the focus, keys go to it, except Escape, which gives the focus back to the page, Shift+Tab, and the
    browser's own shortcuts. The focus is on a text field that is not seen, so composed text, a paste and a phone's
    keyboard work too. On a touch screen a **Keyboard** button brings the keyboard up; a tap on the sim does not.
*   **Stop the sim** waits 5 seconds and shows **Undo** in its place. Leaving the page sends it at once.
*   **Size:** the sim is always wholly in sight. On a phone held sideways the tape makes room for it.
*   **Rings:** a tap shows as a ring where it landed, blue for the agent and ink for a person, for 400 ms. With
    reduced motion it appears and disappears without growing.
*   **Reconnecting:** at once, then after 1, 2, 4 and every 5 seconds. The last picture stays, dimmed, with its age. A
    connection also counts as lost when the computer slept, and when nothing came for a while: each message starts the
    wait again. It is 12 seconds while this person drives, whose beat comes every 5 to 6 seconds and whose control the
    gate gives away after 15, and 35 seconds for one who watches, whose beat comes every 15 to 16. Then half a second
    more, so that a timer that came late in a hidden tab lets waiting messages arrive first.
*   **Titles** say who drives, in the browser's tab too: "You are driving · Tidewater", "The agent is driving",
    "Someone else is driving", "Stopping the agent", and "Nobody is driving", which is how a session opens.
*   **The health window** is a band on the tape that ends at the mark "healthy" and begins 5 seconds before it.
*   **Policy:** `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob: data:;
    media-src 'self'; connect-src 'self'; frame-ancestors 'none'`, with `Referrer-Policy: no-referrer` and
    `X-Content-Type-Options: nosniff`.

## Commands

As in simulators.md, with these additions:

*   `torq sim check --host` prints the watch link and "Sim vps/7f3k" to standard error before the check starts. On an
    SSH host there is no address others can open, so it says that links need `--domain` or `--origin`, and
    `session.watchUrl` is null.
*   `torq sim open --host` prints and opens its link as soon as the session exists, waits until it is `open`, and
    returns. If the session ends first, it prints why and exits 1. With `--print` it opens no browser, for a link that
    goes to a phone. With an `agent` token it is refused before the build, by `tokenKind` of `GET /v1/host`, so it ends
    none of the agent's sessions.
*   `torq sim stop --force` ends a session while a person drives. It needs a `person` token.
*   `torq sim-host token <host> --list` lists the tokens' names, kinds and expiry.
*   A link that gives control is no argument of any process: every account on a machine can read those, and the first to
    use the link has it. On macOS, `osascript` reads it from standard input. On Linux the browser gets a file of mode
    0600, `.torq/sim/open-<random>.html`, which leads to the link, as Jupyter does. The file is not in `/tmp`, which a
    Firefox from Snap can not read, and is removed after 2 minutes, or by the next `open`. In WSL, on a Chromebook, under
    VS Code on another machine and on Windows the browser may not see that file, so the link itself is the argument.
    The command waits for the opener, not for the browser: 3 seconds at most, as `xdg-open` runs a browser in its own
    foreground where it knows no desktop. A Ctrl+C or a terminal that closes ends neither.
*   Ctrl+C before a session is `open` ends it. After a `--keep` check has its result the command returns, and the
    session goes on.
*   The CLI finds a session by `vps/7f3k`, or by `7f3k` when the checkout knows one host.
*   Results and reports that the CLI writes name the host as the checkout does, not by `SIM_NAME`.
*   `torq sim-host remove` prints how to revoke the token without the checkout: over `ssh` for an SSH host, and through
    a host saved over SSH for an https one.
*   A host with another `protocol` is refused, with the side to update named.

**SSH** is the system's `ssh`, with the user's own configuration: `ssh -N -L <folder>/s:127.0.0.1:7788 -o
IgnoreUnknown=* -o ForkAfterAuthentication=no -o ExitOnForwardFailure=no -o ClearAllForwardings=no -o ControlMaster=no
-o ControlPath=none -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o LogLevel=ERROR <target>`.

Torq's own process holds the port on 127.0.0.1 from before `ssh` starts until the tunnel ends, and `ssh` forwards a
unix socket instead of a port. So another account on the same machine can neither take the port, which would give it the
token, nor answer in the gate's place, also while `ssh` signs in, has ended or starts again. Each start of `ssh` gets a
new folder of mode 0700 for its socket, in the temporary folder, or in `/tmp` when that one's path is too long for a
socket or holds a character `ssh` reads as its own. Each connection to the port is passed on to the socket of the `ssh`
that runs; with none, it is closed unread. Those that are open are closed when `ssh` ends. The options keep the user's
config from dropping the forward or handing it to a `ControlMaster`'s process, so Torq's `ssh` signs in for itself.
They keep it from going to the background too, where Torq could not end it. `ssh` before 8.7 does not know that option,
and takes only the first `IgnoreUnknown` it reads, so Torq's names every word: with one word, a config that has its own
`IgnoreUnknown` would no longer be read. `ExitOnForwardFailure` is off because it also counts the config's own
`LocalForward`, whose port another `ssh` to the server may hold: the command's own, when a tunnel that stays starts
beside it. When `ssh` says that it can not make Torq's socket, Torq ends it and says so.
`ssh` writes a note about `TCP_NODELAY` for each connection to a socket, which Torq leaves out of what it passes on.
Torq waits up to 2 minutes for the socket to accept, and then 15 seconds for `/v1/health` through it. SIGINT, SIGTERM
and SIGHUP end `ssh` with the command, except a Ctrl+C that the command uses to end its session first. A command that
gets SIGKILL can not, and its `ssh` would go on for good. So the folder of each socket holds a file `owner`, which names
the process that started `ssh` and the `ssh`, both by pid and start time. Every command first looks at the folders of
its own account in the temporary folder, ends an `ssh` whose owner is gone, and removes its folder.

The commands Torq runs on the server (`torq-sim token`, `SIM_BLOCK`) go through `ssh -T -o IgnoreUnknown=*
-o ForkAfterAuthentication=no -o RemoteCommand=none -o ClearAllForwardings=yes <target> <command>`: with a
`RemoteCommand` in the user's config, or a forward whose port is taken, `ssh` would refuse them.

Requests to `127.0.0.1` go past the proxy that `http_proxy` names, which would read the token: at its start Torq adds
`127.0.0.1` to `no_proxy` and `NO_PROXY` for itself and what it starts.

`torq sim open`, `torq sim agent` and `torq sim check --keep` need the tunnel after they return, and an agent can't
use a command that never ends. So on an SSH host they leave one behind: a process of Torq's own that holds the `ssh`,
one per host, with a record in `.torq/sim/tunnels/`. When a laptop slept or changed its network, it starts `ssh` again
behind the same port, so the open page and the agent's address stay right. An `ssh` that has not signed in after 2
minutes is ended and started again: one that lost its network meanwhile would wait for good. So is one whose socket
something removed from the temporary folder, which `ssh` does not notice. A command hands out an address once the gate
answers through it. It asks the gate every minute and ends when every session this checkout started or opened there has
ended, or 2 hours after the gate last answered. The time a machine was asleep does not count. It asks with the token
the checkout has at that moment, so adding the host again does not end it. The port is free again only when the process has ended, also when it was
killed. `torq sim
list` shows it, and `torq sim stop` ends it with the last session. The records work like the emulator's in
`sim/emulator.ts`, so a killed one is cleaned up by the next command, with its `ssh` and the socket's folder. Commands
and the process change a record only under its lock, `.torq/sim/tunnels/<host>.lock`, so none loses a session that
another adds. The lock names its holder by pid and start time, and that of a killed one is taken away. A command that
does not get the lock in about 5 seconds says so.

On Linux a container or a sandbox (a devcontainer, an agent's bubblewrap) can have the checkout and `/tmp` of the
machine and pids of its own. From inside, the machine's processes look gone, and a pid may name another one. So what
names a pid counts only among processes that see each other. The first pid namespace, which has the same number on every
Linux, uses `.torq/sim/tunnels/`; any other uses a folder in it named after its number, for its records and its locks.
`owner` names the namespace too, and a command ends nothing of another one. Each has a tunnel of its own to the same
host, which `torq sim list` shows only there. One that stays ends with the sandbox it was started in, so an address
from a sandbox that lives for one command ends with that command. A foreign record is not taken for a live one for ever:
the process that keeps a tunnel touches its folders every minute, and any command removes what a foreign one has not
touched for 3 days. A session or a host that is removed ends a foreign tunnel within a minute, as that asks the gate and
reads `hosts.json` itself.

## Alternatives Considered

### The slot calls the gate

*   **Pros:** a slot needs no listening port; a new slot announces itself.
*   **Cons:** the slot then needs a way out to the gate, and with it so does whoever breaks into it.
*   **Reason for rejection:** H1 is the stronger wall, and compose already names every slot.

### One container for each session, made by the gate

*   **Pros:** nothing to wipe; any number of sims.
*   **Cons:** the gate needs Docker's socket, which is root on the machine, behind the one service that faces the
    internet.
*   **Reason for rejection:** the restart, the wipe and the id of each start give the same clean slate.

### Decode the video in the gate, for pictures on the tape

*   **Pros:** a viewer who comes late sees the whole strip.
*   **Cons:** ffmpeg in the image, a decoder for data from a hostile app in the gate, and CPU for each session.
*   **Reason for rejection:** the check's screenshots cover the part that matters most to a late viewer.

### agent-device's own switch for a person's turn

It has one (`takeover hold`), which refuses changes in the daemon until a person is done.

*   **Pros:** ready-made; it answers when the running command has ended.
*   **Cons:** it can't stop a running command, it is lost when the daemon restarts, and simulators.md promises that
    the gate decides. The slot sees every command pass and so knows by itself when none runs.
*   **Reason for rejection:** a second switch beside the gate's own adds a state in which they disagree.

### Cancel the agent's request to stop it

*   **Pros:** the daemon stays, and with it the agent's session.
*   **Cons:** S9: the gesture or the typing goes on.
*   **Reason for rejection:** it does not do what take-over promises.

### One set of video settings

*   **Pros:** no second start of scrcpy between the check and the open session.
*   **Cons:** 15 pictures a second is visibly jerky to the person who scrolls, and 30 during a check costs the CPU
    that a good update needs.
*   **Reason for rejection:** spike A's 200 of 200 was measured at the check's settings. S10 says what the live ones
    cost.

## Risks & Mitigations

| Risk | Mitigation |
|---|---|
| The switch from the check's encoder to the live one loses what happens in between | The slot opens the session, and control, only after the first picture of the new stream |
| A person's connection drops and they keep control | A ping every 5 seconds to the one who drives, and control returns by itself |
| A wrong wipe shows one developer's app to another session | "A used slot is not used again"; the proof looks for files, apps and `adb` keys of the last session |
| Someone takes over a slot's `box` user through agent-device or `adb` | It can't reach the gate's data, another slot or the private network. It can send data out through the sim's internet access, and it could pretend to be a fresh slot and so send out the next session's app: the reason a host is for one team, and strangers' code belongs on a CI runner. The docs say so |
| The gate is reachable from the internet with `--domain` | Secrets of 256 bits, no credential of the developer's to steal, and a security review of PRs 8, 9 and 11 |
| An app fills the disk of the slot | The emulator's data partition is 6 GB by its own configuration; log and steps are limited |
| Many viewers fill the server's connection | Each takes up to 4 million bits a second. One that is too slow skips pictures and does not slow the others. The docs state the number |
| A browser other than Chrome shows the video late or not at all | Tests on Safari and on Chrome for Android before PR 10 is done, above all that the last picture of a movement arrives on a still screen; the fallback of one picture a second |

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each pull request has its tests and its part of `apps/docs/drafts/sim-host.mdx`. Paths are under `packages/torq-cli`
unless they start with `packages/` or another top folder.

### PR 8: `sim/host`

`torq sim check --host` works, with `--keep`, and prints the session's name. Nobody can look at the sim yet, and the
evidence has no video until pull request 9 adds the recorder.

1.  **`src/sim/host/protocol.ts`** (Create). The types and parsers of "Between gate and slot", `Session`, `Mark` and
    `StartOrder`.
2.  **`src/sim/host/gate/{main,http,auth,sessions,slots,files,evidence,tape,live,db}.ts`** (Create). These routes:
    health, host, files, sessions, evidence files, end, and `/live` with `hello`, `session`, `mark` and `log` only.
3.  **`src/sim/host/slot/{main,run}.ts`** (Create). The slot's routes and socket; `runCheck`, and an order without an
    update.
4.  **`src/sim/host/main.ts`** (Create), **`build.ts`** (Modify). The image's entry, `dist/sim-host.js`. The npm
    package leaves it out.
5.  **`src/sim/{check,evidence,logs,build,text}.ts`** (Modify). "What the slot reuses", and the sentence for
    `stopped`.
6.  **`src/sim/emulator.ts`** (Modify). The flags as one exported function.
7.  **`docker/sim/{Dockerfile,start.sh,firewall.nft}`** (Create).
8.  **`src/sim/sdk/install.ts`** (Modify). The host's folder layout.
9.  **`src/sim/host/{compose,hosts,tunnel,client}.ts`** (Create), **`src/docker.ts`** (Modify: `caddyfile` takes the
    service). The written files, `hosts.json`, SSH and the tunnel that stays, and the API's client.
10. **`src/commands/sim-host.ts`** (Create). `init`, `add`, `remove`, `list`, `token`.
11. **`src/commands/{sim,sim-check,sim-list,sim-setup}.ts`**, **`src/args.ts`**, **`src/context.ts`**,
    **`src/cli.ts`**, **`src/ship/redact.ts`** (Modify). `--host`, `--wait`, `list`, `stop`, `files`, `doctor --host`,
    the new token's mask and `outSecret`.
12. **`packages/torq-server/src/adapters/guard.ts`** (Modify). Exports its ranges. No change in behaviour.
13. **Tests** (Create):
    *   `host-auth.test.ts`: every route with each kind of token, expired, revoked, another's session, wrong `Host`,
        wrong `Origin`; an open socket whose token is revoked.
    *   `host-sessions.test.ts`: claim, a booting slot, busy, a token's own open session, each limit, four starts
        cancelled by the gate, a slot that dies, one that is starting again, one that turns off while a session waits,
        a gate that restarts, the same `boot` twice, each `endedBy` with its result, less than 2 GB free.
    *   `host-evidence.test.ts`: names that try to leave the folder, a result that names `../`, sizes, age, a tape
        that an agent tries to fill.
    *   `host-compose.test.ts`: no `privileged`, no Docker socket, loopback only without `--domain`, no Torq
        credential in any file, every documented setting passed on.
    *   `host-firewall.test.ts`: the IPv4 ranges equal those of `guard.ts`, and IPv6 is refused.
    *   `host-check.test.ts`: a whole check against a slot with a simulated sim, and an order without an update.
    *   `host-tunnel.test.ts`, with a stand-in for `ssh`: one for each host, started again on the same port, ended
        with the last session, cleaned up after a kill, after hours of sleep, with a new token, an `ssh` that hangs.
    *   `host-lock.test.ts`, `open-link.test.ts`, `proxy.test.ts`: the lock on a tunnel's record, a link that no
        process has as an argument, and `127.0.0.1` past a proxy.
    *   `out-secret.test.ts`: only the commands on its list print a token.
14. **`scripts/sim-host-proof.ts`** (Create), **`.github/workflows/ci.yml`** (Modify). On a KVM machine: the compose
    folder starts, a check with `--keep` gives its result, a second one right after it replaces it and gives its own,
    S8's list of addresses is out of reach for the app and for `box`, `box` can't look up a name, no process of root
    is left, and the next session finds nothing. It serves nothing outside the runner, which GitHub's terms allow.

### PR 9: `sim/live-gate`

The gate relays, records and lets a person drive. A test client uses it; there is no page and no agent yet, so the
slot answers `stop-agent` with `stopped` at once.

1.  **`src/sim/host/gate/{control,doings,links,recorder,results}.ts`** (Create),
    **`gate/{live,http,auth,sessions,slots,evidence,tape,db}.ts`** (Modify). Pictures and input; the routes for links,
    `enter`, views, `picture`, `shots`, the report and `/e/<secret>/…`. **`src/commands/{sim-host,sim-list}.ts`**
    (Modify): the session's report in `torq sim files`, and `torq sim stop --force`.
2.  **`src/sim/host/slot/{input,screen,settings}.ts`** (Create), **`slot/{main,run}.ts`**, **`protocol.ts`** (Modify).
3.  **`src/sim/scrcpy/{server,control}.ts`** (Modify, Create). `control`, and the message formats of v5.1: touch,
    scroll, key, text, clipboard.
4.  **`src/sim/record.ts`** (Modify). `Mp4Writer` with a chosen file name, and a new file at 100 MB.
5.  **`src/sim/report/{data,html,write}.ts`** (Modify). The session's report: from the tape, with or without a result.
6.  **Tests** (Create):
    *   `host-control.test.ts`: each row of the table; a watcher's and an agent's input; input before `stopping` ends;
        a `stopped` with an old number; none at all; a second person; a page that goes away mid-drag; a new check of
        the same token while a person drives; an agent that tries to end the session or the views.
    *   `host-links.test.ts`: every route with each kind of view; one use by two browsers at once, expiry, revoke, a
        revoked parent, a watcher asking for the log.
    *   `host-live.test.ts`: a late viewer on a still screen, a slow viewer that ends on the last picture, a size
        change, against a recorded stream; the 11th watcher, and a person who comes then; each close code.
    *   `host-report.test.ts`: a session with a check, without one, and with one that `failed`.
    *   `host-endings.test.ts`: a disk that takes no write, and a gate that is killed or started again, at each point
        where a session is written. `host-slots.test.ts`: a slot that hangs.
    *   `scrcpy-control.test.ts`: bytes against scrcpy's own test vectors.

### PR 10: `sim/live-page`

1.  **`packages/torq-dashboard/{sim.html,vite.sim.config.ts}`**, and in **`packages/torq-dashboard/src/sim/`**:
    **`{main,state,socket,decoder,input,copy}.ts(x)`**, **`{stage,driver,facts,tape,log,sheet,alone}.tsx`**,
    **`sim.css`** (Create).
2.  **`packages/torq-dashboard/{package.json,scripts/budget.ts}`** (Modify).
3.  **`src/sim/host/gate/http.ts`**, **`docker/sim/Dockerfile`**, **`build.ts`** (Modify). The gate serves the page.
4.  **`src/commands/sim-open.ts`** (Create), **`src/commands/{sim,sim-check}.ts`**, **`src/args.ts`** (Modify).
    `open`, `share`, and the watch link that `check --host` prints.
5.  **Tests** (Create): `packages/torq-dashboard/tests/sim.spec.ts`: the nine states from a recorded stream, both
    themes, phone and desktop, axe on each; taking over by keyboard alone; reduced motion. In Chromium and WebKit.
    `sim-host-proof.ts` gains L3 (`tests/live-page.ts`): Chrome drives a real sim through the page and types into the
    app, a second browser watches, and the session's report plays its video from its sandbox. By hand, before it is
    merged: Safari on a Mac and Chrome on an Android phone.
6.  Motion and components are the console's. Every press answers at once, sheets close by swipe and Escape, and the
    empty states follow the mock-ups.

### PR 11: `sim/agents`

1.  **`src/sim/host/slot/agent.ts`** (Create), **`slot/main.ts`** (Modify). The daemon, the proxy, and the slot's side
    of take-over.
2.  **`src/sim/host/gate/{agent,agent-commands}.ts`** (Create), **`gate/{http,control,auth}.ts`** (Modify). Routes,
    `session` tokens, the list, marks, cancellation.
3.  **`docker/sim/agent-device/package.json`** and its lockfile (Create), **`docker/sim/Dockerfile`** (Modify).
4.  **`src/commands/sim-agent.ts`** (Create), **`src/commands/sim.ts`**, **`src/args.ts`** (Modify).
5.  **Tests** (Create): `host-agent.test.ts`: a command in each state before `open`, another session's token, a
    cookie, each refused kind of command, an unknown one, a known one with `out`, `saveScript` or `shutdown`, a
    screenshot under the client's own name and under another, a list of requests in one body, a changing command while
    a person drives, typed text and deep links never on the tape, a cancelled request, the real client's `/health` and
    first command in each state, a hostile answer from the slot, the list against 0.22.8's own commands.
    `sim-host-proof.ts` gains S9: a take-over during a long scroll and a long text.

### Verification

*   Unit tests in `bun run test`.
*   `sim-host-proof.ts` in CI's `sim-host` job, which builds the image and runs it on a runner with KVM.
*   On Q2's machine, written into `PROVEN.md`: simulators.md's list for the host, S10 with a real connection from a
    phone and a computer.
*   A security review of PRs 8, 9 and 11 by a reviewer who did not write them.
