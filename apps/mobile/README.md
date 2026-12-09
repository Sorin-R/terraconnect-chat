# Terraconnect Support (iOS + Android)

The agents' app for any Terraconnect Chat server: inbox, WhatsApp-style chat, push notifications with quick reply, Face ID / fingerprint lock.
It is a plain npm project (not part of the pnpm workspace). Expo SDK 58, Expo Router, routes in `src/app`.

```bash
npm ci
npx tsc --noEmit                 # typecheck
npx expo start                   # dev server (needs a development build, see below)
```

## Builds (EAS, under the Terra Connect LTD accounts)

1. `npx eas-cli@latest login` with the company Expo account, then `npx eas-cli@latest init` (writes `extra.eas.projectId` to app.json; push tokens need it).
2. Android push: create a Firebase project, add an Android app `uk.co.terraconnect.support`, upload the FCM V1 service-account key with `npx eas-cli@latest credentials` (Android > Push Notifications).
3. iOS push: the first `eas build -p ios` creates the APNs key and certificates in the Apple Developer account when you sign in.
4. Test build on phones: `npx eas-cli@latest build --profile development` (or `preview` for an installable APK / internal iOS build).
5. Store builds: `npx eas-cli@latest build --profile production` then `npx eas-cli@latest submit -p ios` / `-p android`.

Push notifications do not work in Expo Go; use a development or preview build. Agents type their chat server address on the sign-in screen (remembered on the phone). `app.json` `extra.apiUrl` can pre-fill it for a private build; leave it empty for the public app.
