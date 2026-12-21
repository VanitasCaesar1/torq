# torq-cli

The `torq` command for [Torq](https://github.com/VanitasCaesar1/torq): over-the-air JavaScript updates and update health
counts for NitroUI, React Native and Expo apps. It deploys the server to your Cloudflare account or as a Docker Compose
folder, builds, signs and publishes updates, and controls rollouts and rollbacks. It also builds store apps and uploads
them to TestFlight and Google Play, sends push notifications to React Native apps from a Docker server, and moves a
Cloudflare server to Docker.

```sh
bunx torq-cli init
bunx torq deploy
bunx torq publish
```

Needs Bun 1.4 or later and a NitroUI 0.3.x, React Native 0.88 or 0.89, or Expo SDK 58 or 59 app. `torq init` installs
the Torq packages for the framework it finds: `nitro-ui-torq`, or `react-native-torq` and `react-native-nitro-modules`
(see [React Native and Expo](https://torq.vestapowered.in/docs/react-native)), and `torq-cli` as a dev dependency. See
the repository README and docs for the full setup.

MIT license.
