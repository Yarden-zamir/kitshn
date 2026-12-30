# Connect an app

An app that speaks MCP and OAuth can connect to kitshn by itself, for example ChatGPT, Claude or an editor. You give it one address, it sends you to a page of kitshn, and there you choose what it gets. The app needs no service token and no command line.

A connected app is an ordinary Member. It gets only the Wires that you choose, everybody who may see it finds it in **Who**, and it asks for the rest like any agent.

## The address

Open **Settings → Connected apps** and copy the address, for example `https://kitshn.example.com/oauth/mcp`. It works from the start. Each person can connect apps, and gives them only what they may share themselves.

For this, six addresses of kitshn answer everybody on the internet, without a login. They show nothing about your kitshn, and a call without a valid token does not wake its database. But each such call counts as a request of your [Cloudflare plan](local-cli.md#check-the-free-plan). If strangers send many, turn connected apps off, or add a rate limit for `/oauth/` in Cloudflare.

## Turn it off

With full control of the top Room, open **Settings → Connected apps → Turn off…** and confirm. Every app stops at once, and the addresses close. From a terminal: `kitshn op oauth.set '{"enabled":false}'`. **Turn on** brings the addresses back. The apps then have to connect again. Both need full control of the top Room, and ask for an approval or a passkey only if your share does.

## Connect an app

1. Add the address in the app as a connector or a remote MCP server. Leave fields for a client ID or a secret empty.
2. The app opens a page of kitshn. Sign in as yourself.
3. Check who asks. The website comes first, because it gets the access, so it has to be the one that you use. The name under it is what the app calls itself, and nobody checked it. The page says when you have another app with this name. If it says **This computer**, go on only if you just started the app.
4. Pick the cards. None is picked for you. A card on which other people decide too cannot be picked here: share it with the app on the map afterwards, and they get the request.
5. Pick what the app may do:
   - **See them:** it reads what kitshn shows about these cards, such as their name, Room, notes and state.
   - **See and ask to share:** it can also ask to share one of them. Nobody gets access before the approval. If it names an email address, an owner approves, as when you share with one yourself.
6. Pick 1, 7 or 30 days, and press **Connect with passkey**. Every connection needs your passkey. If you used it for kitshn in this browser in the last ten minutes, Cloudflare does not ask again. After the days that you picked, the app has to connect again.

Every connected app also sees the cards that everyone sees. The page says how many.

If you connected the same app before, the page says what it keeps, until when, and whether it may ask to share already. What you pick comes on top. If its last connection ended because a token came twice, the page warns you.

The page is open for ten minutes. If the app says that it could not connect, start again in the app. After **Deny**, you stay on the page of kitshn, and nothing opens by itself.

## What an app can do

It has four calls: read the map as you gave it (`state.read`), ask to share a card (`wire.share`, `wire.set`), and read what became of a request (`ask.read`). It cannot run a command, deploy, read a secret or approve anything, whatever Wires it holds.

Its request says on which website the app is and who connected it. If you deny it and do not know the app, you can disconnect it there.

To give it another card later, share the card with it on the map, as with any Member. In **Settings → Connected apps**, **See in Who what it may do** opens it.

## Disconnect an app

Open **Settings → Connected apps** and press **Disconnect…**. It loses its access at once, and Undo does not bring it back. What it read before stays with it. An owner sees and disconnects the apps of everybody.

An app whose connection ended stays in the list as **Signed out**, with its Wires, until you connect it again or press **Remove…**. Nobody can use these Wires meanwhile. Requests that it left open end with the connection. Shares that somebody approved for other people stay, and Activity still names the app.

These also end the connection: its time is over, somebody deletes the Member of the person who connected it or gives them another address, somebody uses **Sign out everywhere**, or an owner turns connected apps off. If one of its tokens comes twice, somebody else may have it, so kitshn ends the connection and says so in the list.

With [combined approvals](combined-approvals.md) on, "This wasn't me" and **Revoke** also disconnect every app that the signed out login connected, and each one of yours that kitshn cannot match to a login. The question names them before you confirm. Signing out in the ordinary way ends no app.

A request that an app sends has no "This wasn't me". Deny it, and disconnect the app.

## What the addresses answer

| Address | Always | Pause | Lockdown | Turned off |
| --- | --- | --- | --- | --- |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` | How to connect | The same | 503 | 404 |
| `/oauth/register` | An ID for the app. kitshn stores nothing. | The same | 503 | 404 |
| `/oauth/token` | Tokens | Only renews. Connects nobody. | 503 | 404 |
| `/oauth/revoke` | Ends the connection | The same | 503 | 404 |
| `/oauth/mcp` | Calls | Reads. Refuses shares. | 503 | 404 |

In a lockdown and when it is turned off, kitshn also takes its application in Cloudflare Access away. The addresses then show the login of Access. A lockdown ends no connection: the apps go on after **Resume**.

## If it does not work

If kitshn cannot open the addresses, Settings shows an owner the reason in their place, and nobody else sees anything. kitshn tries again by itself: after a minute at first, then less and less often, and at last once a day. To try at once, turn it off and on again.

- **Settings names another Access application.** kitshn leaves that one alone. Change it in Cloudflare.
- **Settings names an application that kitshn does not know.** Cloudflare made it and its answer got lost, or another kitshn in the same account made it. If no other kitshn uses it, delete it in Cloudflare under **Access → Applications**. kitshn then makes a new one.
- **The app shows a login page, or says that it found no MCP server.** Access still protects the address. An owner sees why in **Settings → Connected apps**.
- **"This kitshn has no KITSHN_STORES_KEY".** Run the installer again. It makes that key.
- **The app has to connect again too soon.** Settings says why under **Details**. Two copies of one app that share their tokens end their own connection.
- **It worked, and then the app sees no card.** Its Wires ended, or somebody removed them. Share a card with it, or connect it again.
