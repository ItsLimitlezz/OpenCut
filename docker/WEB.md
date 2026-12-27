# The web editor on your own server

One computer runs OpenChatCut. You and the people you invite open it in a browser, log in, and edit there: from a laptop, a tablet, a phone or a handheld. Projects, media and exports stay on that computer.

This guide starts with nothing and ends with a login. You type commands into a terminal on the server, but you need not know what they do. For everything else about the service, such as storage and backups, see [Headless OpenChatCut](HEADLESS.md).

## 1. Choose how people reach the server

| | Where it works | What you need |
| --- | --- | --- |
| **[At home](#at-home)** | In your own network | Nothing else. Each device has to be told once to trust the server. |
| **[Private network](#over-tailscale)**, such as Tailscale | Everywhere, but only for devices in that network | An account there, and its app on the server and on every device. Each device has to be told once to trust the server. |
| **[Public domain](#on-a-public-domain)** | Everywhere, in any browser | A domain name, and a server that the internet can reach on the ports 80 and 443. |

If you are not sure, start at home. You can [change it later](#change-the-address) without losing anything. Choose the private network if only you and a few friends will use it from elsewhere: strangers cannot even see the login page.

The editor works at one address only. If you want to use it at home and elsewhere, choose one of the other two and use that address at home too.

## 2. Prepare the server

You need a Linux computer with a processor from Intel or AMD that stays switched on. It needs no screen.

1. Install Docker: follow [the instructions for your Linux](https://docs.docker.com/engine/install/). Then follow [the first section here](https://docs.docker.com/engine/install/linux-postinstall/), so that you can use it without `sudo`, and log in to the server again.
2. Get OpenChatCut:

   ```sh
   git clone https://github.com/ItsLimitlezz/OpenCut.git
   cd OpenCut
   ```

   Until [pull request 11](https://github.com/ItsLimitlezz/OpenCut/pull/11) is merged, the web editor is only on its branch. Get that one instead:

   ```sh
   git clone -b feat/handheld-server https://github.com/ItsLimitlezz/OpenCut.git
   cd OpenCut
   ```

Run every command in this guide in that folder. The settings of the server go into a file with the name `.env` in it. If there is one already, add the lines to it.

## 3. Set the address

### At home

1. Find the number of the server in your network. This prints it first, for example `192.168.1.20`:

   ```sh
   hostname -I
   ```

2. Make sure that it stays the same. In the settings of your router, look for "always assign the same address", "DHCP reservation" or "static lease", and choose the server there.
3. Write this into `.env`, with your number:

   ```
   OCC_WEB_HOST=192.168.1.20
   OCC_WEB_TLS=internal
   ```

`internal` means that the server makes its own certificate, which encrypts the connection. No browser knows it yet, so [step 5](#5-trust-the-server) follows later.

### Over Tailscale

1. Install [Tailscale](https://tailscale.com/download) on the server and on every device that will use the editor, and log in on all of them. For somebody else, invite them to your network or share only this machine with them.
2. Find the full name of the server in the [list of your machines](https://login.tailscale.com/admin/machines). It looks like `nas.tail1234.ts.net`.
3. Write this into `.env`, with your name:

   ```
   OCC_WEB_HOST=nas.tail1234.ts.net
   OCC_WEB_TLS=internal
   ```

Another private network, such as WireGuard, works in the same way. If it has no names, use the number that the server has in it.

### On a public domain

1. At the company where you have your domain, add an `A` record for a name such as `edit.example.com`. Its value is the public address of the server. For a server at home, that is the address of your router, which `curl -4 https://ifconfig.me` shows.
2. Open the ports 80 and 443 to the internet. For a rented server, look for "firewall" in the control panel of the provider. At home, forward both ports to the server in the settings of the router. If your internet provider does not give you an address of your own, this is not possible, so use Tailscale.
3. Write this into `.env`, with your name:

   ```
   OCC_WEB_HOST=edit.example.com
   ```

The server gets a certificate from Let's Encrypt by itself and renews it. Every browser trusts it, so there is no step 5 for you.

Everybody on the internet can see the login page. Use long passwords, and [update](#update) often. Docker opens the two ports even if a firewall such as `ufw` on the server itself says otherwise.

## 4. Start it and make your account

```sh
./docker/install-headless.sh --web --download
```

This downloads about 2 GB, which GitHub built from this version. Without `--download` the server builds everything itself, which can take half an hour or more. It ends with the address of the editor. If it stops with an error, see [If something does not work](#if-something-does-not-work).

Then make an account for yourself. Use your own name in place of `anna`:

```sh
occ_server() {
  docker compose -f docker-compose.headless.yml exec -T server occ "$@" < /dev/null
}
occ_server user add anna --admin
```

This prints a link. If you are at home or in a private network, do step 5 on your device before you open it. The page asks you for a password, and then you are in the editor. Do this on a computer, where you can copy the link. On a handheld you only need the name and the password after that.

The first three lines give the terminal the command `occ_server`. Repeat them whenever you open a new terminal.

## 5. Trust the server

Only if `.env` has `OCC_WEB_TLS=internal`. For the desktop app, also on a handheld such as the ROG Ally, go straight to [In the desktop app](#in-the-desktop-app). The rest of this step is for browsers: until you do it, they warn that the connection is not private.

Get the certificate of your server as a file:

```sh
docker compose -f docker-compose.headless.yml -f docker-compose.web.yml \
  cp web:/data/caddy/pki/authorities/local/root.crt openchatcut.crt
```

Bring `openchatcut.crt` to each device in a way that nobody can change it on: a USB stick, AirDrop, or a message to yourself. It is no secret. Then, once per device:

- **Windows:** open the file, then *Install Certificate*, *Current User*, *Place all certificates in the following store*, *Browse*, *Trusted Root Certification Authorities*, and confirm.
- **Mac:** open the file, so that it is added to *Keychain Access*. Find "Caddy Local Authority" there, open it, and under *Trust* choose *Always Trust*.
- **iPhone and iPad:** open the file. In *Settings*, *General*, *VPN & Device Management*, install the profile. Then switch it on in *Settings*, *General*, *About*, *Certificate Trust Settings*.
- **Android:** in *Settings*, search for "CA certificate", choose *Install anyway* and the file. The names differ a little between makers.
- **Chrome on Linux, also on a Steam Deck:** open `chrome://certificate-manager`, then *Local certificates*, *Custom*, and import the file under *Trusted certificates*.
- **Firefox**, if it still warns: *Settings*, *Privacy & Security*, *View Certificates*, *Authorities*, *Import*, and allow it to identify websites.

Close the browser and open the address again. There is no warning now.

Install this file only on devices of people who trust you. Whoever controls your server could use its certificate to pretend to be other websites to these devices. The private part never leaves the server.

### In the desktop app

The desktop app needs no file. Choose *Connect to a server* above its project list and enter the address, or paste the link for the password. [On a handheld](../HANDHELD.md#connect-to-a-server) you can do all of this with the controller. The app shows the fingerprint of the server and asks whether you trust it. Print the same on the server:

```sh
./docker/web-fingerprint.sh
```

If both are equal, letter by letter, choose *Trust this server*. The app remembers this one certificate for this one address, and asks again only if the server has a new one. That happens after a move to another server, or if you deleted the volumes of Docker. Without such a reason, do not go on: somebody may be pretending to be your server.

## Work in the editor

- **Change machines whenever you like.** Your changes are saved while you work. On the next machine, open the project: it is as you left it, with the playhead in the same place.
- **One window edits at a time.** Others who have the project open see your changes as you make them. *Take over* lets them go on in your place. If a window still has changes that the server does not know, it asks what to do with them, and can save them as a copy.
- **Without a network** you can go on editing in a window that is open. Your changes stay in that browser and are saved when the connection is back. Uploads go on by themselves too.
- **Exports are made on the server.** You can close the window. The file waits for you, and for everybody else in the project, under *Export History*.
- **Deleted projects** go to the *Trash* above the project list, where you can restore them. They stay there and keep their space on the disk.
- **On a handheld or a phone** the editor has a layout for small screens, for touch or a controller. The desktop app of a handheld opens it when you [connect to the server](../HANDHELD.md#connect-to-a-server). In a browser it opens by itself on small touch screens; elsewhere add `/?ui=handheld` to the address. A controller is enough, also to log in: press A on a field, and a keyboard appears. Hold a phone sideways to edit. More in [OpenChatCut on a handheld](../HANDHELD.md#this-device-or-a-server).
- **Language, colours and shortcuts** are yours alone, and each browser keeps its own.

Drafts for JianYing and exports of single motion graphics are only in the desktop app.

## Add people

Everybody gets an account of their own:

```sh
occ_server user add ben --name "Ben Ruiz"
```

Send Ben the link that this prints. It works once and for three days. Ben chooses his password himself, and you never see it. He logs in with `ben`. For another link, use `occ_server user reset ben`.

A new person sees no projects except those that they make themselves. Give them one of yours by its name:

```sh
occ_server user grant ben "Summer trip" --role editor
```

| Role | What the person can do in this project |
| --- | --- |
| `viewer` | Watch it, look around, and download its media and finished exports. |
| `editor` | Also edit, upload, export, rename and delete. |
| `owner` | Also accept or reject what an agent suggests. |

An **admin** (`user add ... --admin`) opens every project and uses everything that costs money or needs your keys, such as Claude and the generation of images, video and voices. Nobody else can. Make somebody an admin only if you would also give them your keys.

| To | Use |
| --- | --- |
| see everybody and their projects | `occ_server user list` |
| change a role | `occ_server user grant` again with the other role |
| take a project away | `occ_server user revoke ben "Summer trip"` |
| lock somebody out, and let them in again | `occ_server user disable ben`, `occ_server user enable ben` |

What you take away ends within seconds, also in a window that is open. Only an export or an agent that is already at work still finishes. This also holds for [the agents that somebody connected](#use-your-own-claude-code-with-this-server). Accounts can only be changed here on the server, not in the editor. This is on purpose: see the next section.

### Share only with people you trust

Titles, effects and templates in a project are small programs. They run in the browser of everybody who opens the project, with the rights of that person. So somebody who can edit a project with you can, with enough skill, run a program in your session: open your other projects, change them, or use your keys if you are an admin. It cannot make a key for an agent, because that needs your password. The program also runs on the server when it exports the project. From there it can reach your network, and media of other projects if it knows their file names, for example from a project that the person could open before.

Otherwise people who share no project with each other stay apart: they see neither the projects nor the media of the others. This does not hold for an admin, who sees the projects of everybody in the list: opening one runs its programs with everything that an admin may do. And the person who runs the server can see everything.

So this is made for you, your friends or your team. It is not made for strangers who sign up. If you want to look at the project of somebody you do not know well, do it from an account without `--admin` that has no other projects.

## Use your own Claude Code with this server

Everybody with an account can let their own Claude Code work in their projects here. You tell it what you want, such as "cut the pauses in Summer trip", and it does the work on the server. Codex, Cursor and other programs that know MCP can do the same.

You use your own Claude account, on your own computer. Its use counts there and costs the owner of the server nothing. The server never asks for your Claude login. If a page here ever does, do not enter it.

### Connect it

1. On your computer, [install Claude Code](https://code.claude.com/docs/en/setup) and log in to it with your Claude account, as its own guide says.
2. On the same computer, open the editor in a browser. Choose *Connect your own Claude Code* above the project list. In an open project it is in the bar at the top, and on a handheld in the menu.
3. Choose *New key*. Give it a name, such as "My laptop". Leave the rest as it is if you are not sure. Enter your password for this server, not the one for Claude.
4. Choose the system of your computer. The page now shows one or two commands. Copy each into a terminal and press Enter. On Windows, use *PowerShell*. If there is a command for the certificate, run it first: Claude Code does not look at what you told your browser in step 5 of this guide.
5. Close Claude Code, open a new terminal and start it again. Say: "List my OpenChatCut projects".

The commands contain the key, and the page shows it only once. It is like a password: whoever has it can work in your name. If it got lost, revoke it and make a new one.

### What it may do

At first it can look at your projects and suggest edits. You decide about each of them in the editor, under *Suggested edits*. Only an owner of the project can accept one. If somebody changed the project after a suggestion was made, ask for a new one.

You can allow more when you make the key:

| Right | What it means |
| --- | --- |
| *Edit directly* | It changes projects without asking. You can go back with the version history, which shows your name and that of the key. |
| *Upload media*, *Export videos*, *Create projects* | As the names say. |
| *Approve by itself* | It accepts suggestions without you. Then nobody checks them any more. |

It is often easier to upload media in the browser first and then to let Claude work with it.

A key never can do more than you. In a project where you are a `viewer`, it can only look. If your role changes, so does what the key can do, at once. Projects that you cannot open stay closed, and so do the settings, the folders of the server, and everything that costs its owner money, such as the generation of images. Claude then says why. Only a key of an admin can have two more rights, which start with a warning: to read the approved folders, and to use the agent of the server, which spends your keys.

While Claude changes a project, nobody else can edit it, as with [two windows](#work-in-the-editor).

### When you do not need it any more

Open the same page and choose *Revoke*. The key stops working at once, also in the middle of something. You also see there when each key was last used. Then run `claude mcp remove --scope user openchatcut-server` on your computer. You need this too before you connect it again with a new key.

A key works for 90 days, unless you choose another time, up to a year. Everybody can have ten. All your keys stop for good when your password changes, and wait while your account is disabled.

**For the admin:** the same page also shows the keys of all others, without their secrets, and you can revoke them. The server has `occ_server key list` and `occ_server key revoke` for this. The keys that you made there [for SSH](REMOTE.md) are not on the page and do not work at the address of the editor.

### If it does not connect

| What Claude Code says | What to do |
| --- | --- |
| Something about a `certificate`, such as `self-signed certificate in certificate chain` | The first command did not run, or Claude Code was open meanwhile. Run it again, close all terminals and start Claude Code in a new one. |
| `401`, or that the key does not work | The key was revoked, has expired, or your password has changed. Make a new one. |
| `429` | A wrong key was tried too often. Wait 15 minutes. |
| No connection | Can the browser on that computer open the editor? If not, solve [that](#if-something-does-not-work) first. |

## Passwords and lost devices

- **Somebody forgot their password:** `occ_server user reset ben` prints a new link. The old password stops working at once, and Ben is logged out everywhere.
- **You forgot your own:** the same command with your login. Whoever has the terminal of the server always gets in.
- **A device was lost or stolen:** `occ_server user sessions revoke ben` logs Ben out everywhere. His password stays, and so do the keys of his agents. If the device knew the password or had a key, use `reset`, which ends both.
- **Too many wrong passwords:** after ten, that login has to wait 15 minutes, and after thirty, everybody behind the same internet connection. Windows that are open go on working. Whoever can see the login page can keep somebody out in this way, but not get in.
- **On a device that is not yours,** log out when you are done. Otherwise you stay logged in until you have not used it for 14 days, and for at most 30.

## Approve folders of the server

The editor sees nothing of the disks of the server, until you approve folders there. Admins can then choose files and folders in them in the editor. Nobody else can. This is for footage that is already on the server, or on a NAS that is mounted on it:

```sh
./docker/folders.sh add /mnt/nas/Videos
```

It prints a second command. Run that too, so that the server starts again with the folder. Exports that are running go on afterwards.

| To | Use |
| --- | --- |
| let the server also write into a folder | `./docker/folders.sh add /mnt/nas/Videos --writable`. Without it, it only reads. |
| see what is approved | `./docker/folders.sh list` |
| take a folder away | `./docker/folders.sh remove /mnt/nas/Videos`. The files stay. |

Everybody sees a folder by the last part of its path, here "Videos". The rest of the path stays on the server. A link in the folder that leads out of it is not followed. The server works as the user with the number 1000, so that user has to be allowed to open the folder, and to write into it if you add `--writable`. You cannot approve `/`, or a folder that contains this program and its settings.

### A folder on a NAS

Mount the NAS on the server itself, with a line in `/etc/fstab`, and approve the folder at which it is mounted. For example, with the option `nofail`, so that the machine also starts without the NAS:

```
nas:/volume1/media  /mnt/nas  nfs  nofail,_netdev  0  0
```

- **If the NAS is off when the server starts,** the server starts anyway. The folder is shown as "Not reachable now" until the NAS is mounted, and the server neither reads nor writes there meanwhile.
- **Once it is mounted,** the folder appears by itself if you approved the folder at which the NAS is mounted, here `/mnt/nas`. A folder further inside, such as `/mnt/nas/Videos`, only appears after `occ_compose restart server`, because Linux tells the container only about the first kind. The script reminds you of this.
- **With `x-systemd.automount`** in that line, the NAS is only mounted when somebody opens the folder. If it is off then, Docker cannot open the folder and does not start the server at all, not even later. So the script refuses such a folder. Use `nofail` instead. If the NAS is always on and you prefer to start the server by hand after a problem, add `--on-demand`.
- **After you unplugged a disk and plugged it in again,** use `occ_compose restart server`.
- **Reading only** is ensured twice: by Docker, and by the server itself. If the NAS is mounted only after the server has started, Docker does not do its part until the next restart. To be sure in any case, mount the NAS with the option `ro`.

`occ_compose` is defined under [Backups](#backups). The approvals are in the file `docker-compose.folders.yml`, which updates keep. The files in approved folders are not in your backups.

## Update

### With a button in the editor

Run this once on the server:

```sh
./docker/update-helper.sh install
```

From then on, an admin can open the account menu at the top right and choose *Update server*. A dot at the menu says that there is a new version. *Update now* makes a backup, downloads the new version and puts it in place. If it does not start, the old one comes back, and the window shows why. Exports that are running go on afterwards.

The editor itself cannot update anything, because that would give it control over the whole machine. The command above starts a small helper outside of it, as you and without root, which also starts with the machine. All that the editor can tell the helper is "look for a new version" and "update". The helper only takes the newest version of the branch that you downloaded, and only once GitHub has finished building it. To see what it did, look into `docker/.update-log`. To stop it for good, run `./docker/update-helper.sh remove`.

If you changed a file of the program on the server and the new version changes it too, the button refuses. Settings in `.env` never get in the way.

### On the server

```sh
git pull
./docker/upgrade-headless.sh --web --download
```

Without `--download` it builds the new version there. This makes a backup, builds the new version and puts it in place. If the new version does not start, the old one comes back. Tell the others first: for a few minutes the editor does not answer. To go back later, use `./docker/upgrade-headless.sh --rollback --web`. [More about upgrades](HEADLESS.md#upgrade-and-go-back)

Always add `--web`, also when another guide says to run `install-headless.sh` or `upgrade-headless.sh`. If you installed with `--agent`, add that as well, also to `update-helper.sh install`.

## Backups

Make a backup every night on another disk: see [Backup and restore](HEADLESS.md#backup-and-restore). It has all projects and media, the accounts with their passwords, and who may open what. After a restore on a new server everybody has to log in again and make new [keys for their agents](#use-your-own-claude-code-with-this-server) unless you add `--keep-keys`, and somebody whom you had disabled after the backup is no longer disabled, so look at `occ_server user list`. A library that has accounts keeps its own.

Not in it are the keys of providers, the file `.env`, the approvals in `docker-compose.folders.yml` and the certificate. Keep a copy of these two files. After a move to another server, repeat step 5.

For the commands in that guide, use these two in place of the ones it defines:

```sh
occ_compose() {
  docker compose -f docker-compose.headless.yml -f docker-compose.web.yml \
    $([ ! -f docker-compose.folders.yml ] || echo -f docker-compose.folders.yml) "$@"
}
occ_server() {
  occ_compose exec -T server occ "$@" < /dev/null
}
```

## Change the address

Change `OCC_WEB_HOST` in `.env`, and run `./docker/install-headless.sh --web --reuse-image`. Accounts and projects stay. Everybody has to log in again at the new address. Before you change it, let everybody open the editor once more, so that nothing that a browser has not sent yet stays behind at the old address. Links to choose a password that have not been used need the new address, so make new ones.

If another program uses the port 443 or 80, add other ones, for example:

```
OCC_WEB_PORT=8443
OCC_WEB_HTTP_PORT=8080
```

The address is then `https://192.168.1.20:8443`. If the machine has several addresses and only one of them shall answer, name it with `OCC_WEB_BIND=192.168.1.20`. On a public domain this does not work, because Let's Encrypt asks at the usual ports.

## If something does not work

| What you see | What to do |
| --- | --- |
| The installer says `Set OCC_WEB_HOST` | Write the address into `.env`: step 3. |
| The installer says `port is already allocated` or `address already in use` | Another program has the port: [use other ones](#change-the-address). |
| The browser says that the connection is not private | At home and in a private network: step 5. On a public domain, see the next line. |
| No connection on a public domain | `occ_compose logs --tail 50 web` says why there is no certificate. Usually the name does not lead to this server yet, or port 80 or 443 is closed. |
| No connection at home | Is the device in the same network, and not in one for guests? Does `hostname -I` still show the number in `.env`? |
| The desktop app says that the certificate has expired or belongs to another address | Use the address in `.env`, and check the clock of the device. |
| *Update server* says that I have to run something first | The helper does not run: `systemctl --user status openchatcut-update`, or [start it](#with-a-button-in-the-editor). |
| The installer says `error while creating mount source path` or `not a shared or slave mount` | An approved folder is gone or cannot be opened. Mount its disk again, or take it away with `./docker/folders.sh remove`, and run the installer again. |
| A folder is "Not reachable now" | Is its disk or NAS mounted? `ls` on the server shows it. If it is, use `occ_compose restart server`. If that does not help, the user with the number 1000 may not open it. |
| `502` | The service is starting or has stopped. `occ_server status` says what is wrong, and `occ_compose logs --tail 50 server` shows its last messages. |
| The link to choose a password has expired or was used | `occ_server user reset <login>` prints a new one. |
| An empty page, or an error about SSL, at another address of the server | The editor answers only at the address in `.env`. Use that one. |

`occ_compose` is defined under [Backups](#backups).

## How it is protected

Everything goes through [Caddy](https://caddyserver.com), a second container that encrypts the connection. It is the only one that others can reach, and it passes on only what is meant for the editor. The address for the operator and for the keys that you made for SSH stays closed, as without `--web`. Without a login, only one thing gets in: a program with a [key that somebody made for their own agent](#use-your-own-claude-code-with-this-server). Such a key opens nothing but the tools for agents and their files, and a wrong one is slowed down like a wrong password. The container has only the disks that Docker gives it and the [folders that you approve](#approve-folders-of-the-server). Passwords are stored as scrypt hashes, and sessions and links only as checksums.

With `--web` the service itself can reach the internet and your local network, because agents, generation and online media need that. Without it, [it cannot](HEADLESS.md#model-providers).

To remove the web editor and keep the service and all projects:

```sh
docker compose -f docker-compose.headless.yml -f docker-compose.web.yml rm --stop --force web
./docker/install-headless.sh
```
