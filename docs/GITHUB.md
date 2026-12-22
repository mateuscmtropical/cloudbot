# GitHub

The GitHub card in Connect apps opens the GitHub page, where the person approves the access and comes back. The bot
then works with `git` and `gh`. GitHub lets no app register itself, so the admin of the server creates one GitHub OAuth
app once. It is free, and everyone on the server connects with it. Each person signs in with their own GitHub account.

Without that app the card still works. It asks for a GitHub access token in the chat instead.

## Set up the app

1. On GitHub open Settings, Developer settings, OAuth Apps and press **New OAuth app**. The direct address is
   <https://github.com/settings/applications/new>.
2. Give it a name, such as CloudBot. People see this name when they approve. The homepage is the address of your server.
3. Set the authorization callback URL:
   - On a hub, the main address of the hub with the callback path, such as `https://example.com/api/apps/oauth/callback`.
     Every person uses this one address. The hub sends each browser on to its owner.
   - On a server that runs on its own, its public address with the same path, such as
     `https://bot.example.com/api/apps/oauth/callback`.
4. Leave the device flow off. Press **Register application**, then **Generate a new client secret**.
5. Copy the client ID and the client secret.

## Give it to CloudBot

Add the two lines to the install `.env`, which is `/opt/cloudbot/.env` unless `CLOUDBOT_INSTALL_DIR` was set at install
time:

```sh
CLOUDBOT_GITHUB_CLIENT_ID=your-client-id
CLOUDBOT_GITHUB_CLIENT_SECRET=your-client-secret
```

Then run:

```sh
sudo cloudbot update --all
```

The update starts each person's container again with the app. The client secret stays in the server process. The bot and
the model never see it. A server that runs without the installer reads the same two variables from its own environment.

## What the bot can do

- The page asks for the scopes `repo`, `read:org` and `gist`, the ones the official `gh` CLI needs. That covers every
  repository the account can reach. To give a bot only some repositories, save a fine-grained token for it instead.
- The scopes do not cover workflow files, so GitHub refuses a push that changes `.github/workflows`.
- An organization may have to approve the app before the bot sees its private repositories.
- The access belongs to one bot. Remove on the card forgets it here. To end it on GitHub too, revoke the app under
  Settings, Applications, Authorized OAuth Apps.
- Every write, such as a push, goes through the same review and approval as before.
