# Add Google to map login

Install kitshn first and sign in with your email code. Keep that window open while you test Google.
The optional setup below adds one Google or Google Workspace provider to the map and its passkey path.
It keeps existing login methods, policies and independent passkey checks. Google can sign in as any existing person with the same email, including an owner. Access may not identify which provider authenticated them.

Use a local terminal with the kitshn installer, curl, jq, tar and base64.
Have your Cloudflare token ready. The setup asks for it and does not show it.
The token needs read access to Workers scripts, zones, the Access organization and identity providers.
It needs **Access Apps and Policies Edit** to create and remove the test application and update login methods.

Use the [shell installer](https://kitshn.com/install.sh). Save it as `kitshn-install.sh`. Replace the address and email with your map and one installed owner. If your token can see several accounts, the installer takes the one whose kitshn has that address. If it cannot tell, it lists them. Then set `KITSHN_ACCOUNT_ID` to the account that owns the map.

```sh
KITSHN_HOST=kitshn.example.com KITSHN_OWNER_EMAILS=owner@example.com \
  sh kitshn-install.sh --google-login
```

## When Google is missing

1. Review the applications that inherit every account login method. If prompted, type `pin` to preserve their current choices. Future account login methods will need to be enabled separately for those applications.
2. If setup stops at another application, ask its owner to select its current login methods in Access. Rerun setup.
3. In Google Cloud, create a web OAuth client. Use the exact redirect URI printed by setup.
4. Before saving a provider, check that no application now inherits every account login method. New providers become available on all such applications.
5. In Cloudflare Zero Trust, open **Login methods**. Add Google as **kitshn Google**. Enter the client ID and secret there only.
6. Run the command again.

## Test and enable

1. Enter the ID of the listed Google provider you want. Setup creates a separate Access application on `/kitshn-google-check`.
2. Open the test URL in a new private window. Choose your owner account and complete the passkey check.
3. Confirm that Access returned you to the test path. If Google or the passkey check failed, press Enter to cancel.
4. Enter your owner email in the terminal to confirm the test. Setup relies on your confirmation. It does not collect your browser session.
5. After setup confirms the settings, open the map in another private window. Verify Google and your original login method separately.

Setup removes the test application before updating the passkey application and then the map. If interrupted, run the same command and select the same provider.
Setup checks the existing test application before reusing it. An unexpected application needs review in Access.
If Access already allows that provider, setup reports the existing selection without changing or testing it.

## Your other apps

An app that you add from then on offers Google too. An app from before keeps its login methods, and offers Google only if it accepts every method of the account. To add Google to one, open its application in Access (its name is **kitshn** and the address), select Google under its login methods and save. If the app has separate applications for its login path, do the same there.

## Undo the change

Open **kitshn admin** and **kitshn passkey** in Access. Remove only the added provider from each application where setup added it.
Keep the email code selected. Leave the account provider in place for other applications.
