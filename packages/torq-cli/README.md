# torq-cli

The `torq` command for [Torq](https://github.com/VanitasCaesar1/torq): over-the-air JavaScript updates and update health
counts for NitroUI, React Native and Expo apps. It deploys the server to your Cloudflare account or as a Docker Compose
folder, builds, signs and publishes updates, and controls rollouts and rollbacks.

```sh
bun add nitro-ui-torq
bun add -d torq-cli
bunx torq init
bunx torq deploy
bunx torq publish
```

Needs Bun 1.4 or later and a NitroUI 0.3.x app. A React Native or Expo app installs `react-native-torq` instead of
`nitro-ui-torq` ([React Native and Expo](https://torq.vestapowered.in/docs/react-native)). See the repository README and
docs for the full setup.

MIT license.
