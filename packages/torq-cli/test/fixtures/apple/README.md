These responses are written from Apple's App Store Connect API documentation, not recorded from Apple. The ids, bundle
ids, build numbers and upload URLs are made up. The spike (docs/designs/ship.md, Q7) replaces them with recorded ones.
The spike also confirms the `buildUploads` state shape (`attributes.state` with `state`, `errors` and `warnings`) and the errors a FAILED upload carries.

The setup fixtures (`certificates-empty`, `bundle-ids`, `bundle-id-capabilities-*`, `profiles-*`) follow the same documents:
the certificates, bundle ids, bundle id capabilities and profiles lists. A certificate and a profile that Torq creates are
built by the test from the request, because each carries the key or certificate the test just made. The spike checks
whether `filter[certificateType]` takes `DISTRIBUTION,IOS_DISTRIBUTION` together, and whether Apple refuses a second
profile with the same name (Torq makes the new one first, then deletes the older ones).
- whether Apple allows two profiles with the same name
