# The web editor on your own server

One computer runs CTD Edit Studio. You and the people you invite open it in a browser, log in, and edit there: from a laptop, a tablet, a phone or a handheld. Projects, media and exports stay on that computer.

This guide starts with nothing and ends with a login. You type commands into a terminal on the server, but you need not know what they do. For everything else about the service, such as storage and backups, see [Headless CTD Edit Studio](HEADLESS.md).

## The short way, at home

On a Linux computer, one command does steps 2 to 4 for a server in your own network. The computer needs a processor from Intel or AMD, about 12 GB of free space, and the internet. On Ubuntu and on Debian 13 or newer the command also installs Docker. On another Linux it prints the lines with which you install Docker yourself.

```sh
curl -fsSL https://raw.githubusercontent.com/ItsLimitlezz/ctd-edit-studio/main/docker/get-server.sh | sh
```

Run it as your normal user, without `sudo`. It also makes a folder "CTD Projects" in your home folder, and lets admins of the editor use [some places of this computer](#approve-folders-of-the-server). If it asks for a password, it is the one with which you log in to this computer. If the terminal says that it does not know `curl`, run `sudo apt-get install -y curl` first, and if it does not know `sudo` either, `su - -c 'apt-get install -y curl'`. If all you see is a line that starts with `curl:`, the computer does not reach GitHub, so check its internet connection first.

It ends with a link, where you choose your password. Then go on with [step 5](#5-trust-the-server). If it stops, it says why and what to do. After that, run the same command again: it goes on where it stopped, also if you closed the window or the computer went off in the middle. If you lost the link, the same command prints a new one. You do not have to restart the computer, and when it restarts, the server and its update button start by themselves.

Your router should always give this computer the same number: see [At home](#at-home), point 2.

Downloading the image with `docker pull` is not enough: the server also needs its settings, a second container and its storage.

For a private network or a public domain, or to decide everything yourself, start here:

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

1. Install Docker: follow [the instructions for your Linux](https://docs.docker.com/engine/install/). Then follow [the first section here](https://docs.docker.com/engine/install/linux-postinstall/), so that you can use it without `sudo`, and log in to the server again. `docker compose version` has to print a version: the package `docker.io` needs `docker-compose-v2` next to it on Ubuntu, and `docker-compose` on Debian 13.
2. Get CTD Edit Studio:

   ```sh
   git clone https://github.com/ItsLimitlezz/ctd-edit-studio.git
   cd ctd-edit-studio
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

This downloads about 1.2 GB, which GitHub built from this version. Without `--download` the server builds everything itself, which can take half an hour or more. It ends with the address of the editor. If it stops with an error, see [If something does not work](#if-something-does-not-work).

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
- **Deleted projects** go to the *Trash* above the project list, where you can restore them. They stay there and keep their space on the disk until somebody [deletes them for good](#free-space-on-the-disk).
- **On a handheld or a phone** the editor has a layout for small screens, for touch or a controller. The desktop app of a handheld opens it when you [connect to the server](../HANDHELD.md#connect-to-a-server). In a browser it opens by itself on small touch screens; elsewhere add `/?ui=handheld` to the address. A controller is enough, also to log in: press A on a field, and a keyboard appears. Hold a phone sideways to edit. More in [CTD Edit Studio on a handheld](../HANDHELD.md#this-device-or-a-server).
- **Language, colours, shortcuts and the size of the interface** are yours alone, and each browser keeps its own. The size is in the account menu at the top right. The layout for handhelds has none, because it fits itself to the screen.

### What you can export

*Export* offers the same as the desktop app. The server makes the file, your browser downloads it, and it stays under *Export History*. Editors can start exports. Viewers can download finished ones.

| Output | What you get |
| --- | --- |
| Video, audio | One file. |
| Motion graphics | Each one with a transparent background, as ProRes 4444 (`.mov`) or WebM. Several come as one ZIP. For a single one, right-click it on the timeline or open its menu in the media pool. |
| Subtitles | A text file that your browser writes. |
| Editing project | An FCPXML for Premiere Pro or DaVinci Resolve. With *Bundle motion layers* it is a ZIP that also holds them. Other media is not in it: link it again in the other program. |
| JianYing draft | A ZIP with the draft and all media that it uses. |

**A draft for JianYing or CapCut** goes on the computer where that program is installed:

1. Unpack the ZIP. It holds one folder with the name of your project.
2. Move the whole folder to where the program keeps its drafts. The export window shows the usual place. If you changed it in the settings of the program, use that one.
3. Restart the program and open the draft.

The draft names its media without fixed paths, so the folder may lie anywhere. We could check this only without the programs themselves: tell us if yours shows media as offline, and link it to the folder `assets` in the draft meanwhile. JianYing 6.0 and later encrypts its drafts and may not open this one. Use JianYing 5.9 or older, or CapCut. As in the desktop app, effects, transitions and styles of CTD Edit Studio are not in a draft.

**Quality check:** the server looks through a finished video for black or frozen pictures, silence, a wrong size or length, and captions too close to the edge. You see the result in the export window and under *Export History*. It never holds back the file. Turn it off with the switch in the export window; your browser remembers that.

### Connect the chat to an AI

The chat cannot answer until you connect an AI. As an admin, you see a box with three buttons above your projects and in the chat. One of them is enough:

- **Use a Claude subscription**: see [below](#use-your-claude-subscription-in-the-chat).
- **Use a ChatGPT subscription**: see [below](#use-your-chatgpt-subscription-in-the-chat).
- **Enter an API key**: of Anthropic, or of another provider in the list beside it. It works as soon as you click *Save*, without a restart.

Everything else is in *Settings*. What it says there is meant for a server:

- **GitHub Copilot** is already on the server: see [below](#use-github-copilot-in-the-chat).
- **Ollama and LM Studio** can run on another computer in your network. Enter the address of that computer, such as `http://192.168.1.20:11434/v1`. `localhost` would be the server itself. The program has to accept connections from the network: start Ollama with `OLLAMA_HOST=0.0.0.0`, or turn on *Serve on Local Network* in LM Studio.
- **Local models**, for transcription, music analysis and search by what a picture shows, are free. The server downloads each of them once, when you ask for it on its page. After that they work in the browser of whoever uses them, so a fast computer in front of you helps, not a fast server.
- **xAI** needs an API key. A SuperGrok subscription only works in the desktop app.

### Use your Claude subscription in the chat

An admin can let the chat in the editor work with their own Claude account, without an API key:

1. Open *Settings*, choose *Anthropic · Claude Code* and click *Install Claude Code*. The server downloads the official program from Anthropic, about 300 MB. A Claude Code that is already on the server computer does not help, because the editor runs in a container and cannot see it.
2. The page then shows a command. Run it in a terminal of the server. It prints a link: open it on any device, sign in, and paste the code that you get back into the terminal.
3. Click *Refresh status* on the page. Then choose Claude Code as the model of the chat.

You sign in with Claude Code itself, so the editor never sees your password or the code. The sign-in stays on the server and survives updates. To sign out, run the same command with `logout` in place of `login`.

The chat of every admin of the server uses this account. A Claude subscription is for one person, so if somebody else is an admin too, use an API key instead.

### Use your ChatGPT subscription in the chat

This works with Codex, the program of OpenAI, and needs no terminal:

1. Open *Settings*, choose *OpenAI · Codex* and click *Install Codex*. The server downloads the official program of OpenAI, which takes about 420 MB on the disk. You can close the window meanwhile.
2. Click *Use device code*. The page shows an address and a code. Open the address on any device, sign in to ChatGPT and enter the code. If ChatGPT refuses, allow device codes in its security settings first. In a workspace of a company, its administrator has to allow them.
3. The page notices by itself that you are signed in. Then choose Codex as the model of the chat.

You sign in on the page of OpenAI, so the editor never sees your password. The sign-in stays on the server and survives updates. *Log out* on the same page removes it. *Update Codex* gets the newest version; wait until the chat has finished, because it starts Codex again.

This account, too, is used by the chat of every admin, and a ChatGPT subscription is for one person.

### Use GitHub Copilot in the chat

Its program is already part of the server, so there is nothing to install. Open *Settings* and choose *GitHub Copilot*. Run the command from the page in a terminal of the server, open the address that it prints on any device, and enter the code. Then it asks whether it may store the token as plain text: answer `y`, because a container has no keychain, and without it the sign-in is lost. Click *Refresh status* on the page.

The token lies in the folder of the projects on the server, in `copilot/config.json`. Only the server and whoever controls its computer can read it. To sign out, delete that file and restart the server:

```sh
docker compose -f docker-compose.headless.yml exec server rm /home/node/.openchatcut/copilot/config.json
docker compose -f docker-compose.headless.yml restart server
```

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
| `owner` | Also accept or reject what an agent suggests, and delete the project for good. |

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
5. Close Claude Code, open a new terminal and start it again. Say: "List my CTD Edit Studio projects".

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

Admins can choose files and folders of the server in the editor, such as footage on a NAS. Nobody else can. The editor only sees the places that are approved. These are approved by themselves, for reading and writing, so that you can choose a folder without a terminal:

- **CTD Projects** in the home folder of whoever installed the server. The installer makes it.
- **mnt** and **media**, which are `/mnt` and `/media`. This is where Linux has other disks, memory sticks and a NAS. A disk that you mount there later appears by itself.

Your home folder itself is never approved by itself, because it has your keys and sign-ins. If the home folder of somebody is on a disk below `/mnt` or `/media`, that place is left out. So is one that has this program in it. [Approve a part of it](#approve-other-folders) yourself then.

This happens once: when you install the server, or with the first [update](#update) that knows it. What you had approved before stays as it is. If you had approved a folder below `/mnt` or `/media` for reading only, that place is left out too, so that the server still cannot write there.

### If you do not want this

Take away what you do not want. No update brings it back:

```sh
./docker/folders.sh remove /mnt
./docker/folders.sh remove /media
./docker/folders.sh remove "$HOME/CTD Projects"
```

Each prints a second command. Run that once at the end. The files stay.

To have none of them from the start, write `OCC_USUAL_FOLDERS=none` into `.env` before you install or update. With the short way, put it in front of `sh`: `curl … | OCC_USUAL_FOLDERS=none sh`. For other places than `/mnt` and `/media`, write them there instead, separated by colons: `OCC_USUAL_FOLDERS=/srv/films:/data`.

Whoever is an admin in the editor can look into every folder of these places that the server can open, and the server can write into those that belong to the user with the number 1000. So make only people an admin whom you would let use these disks.

### If the server cannot write into a folder

The server works as the user with the number 1000. On most computers this is the first person who got an account there. `id -u` shows your number. If yours is another one, the installer still lets the server write into *CTD Projects*, or says what to do.

The editor says so if you choose a folder into which the server cannot write:

| The folder is | What helps |
| --- | --- |
| `/mnt` or `/media` itself, or the top of a new disk | Make a folder for the server there: `sudo install -d -o 1000 -g 1000 "/mnt/disk/CTD Projects"`. Do not give it all of `/mnt`. |
| a folder of somebody else | The same, in that folder. Or let both use it: `sudo setfacl -R -m u:1000:rwX,d:u:1000:rwX /mnt/disk/films`, from the package `acl`. |
| on a disk with exFAT or NTFS, or on a Windows share | These do not know who owns a file. Add `uid=1000,gid=1000` to the options of the disk in `/etc/fstab`, and mount it again. |
| on a NAS with NFS | Change the permissions on the NAS. |

### Approve other folders

For anything else, approve the folder on the server:

```sh
./docker/folders.sh add /mnt/nas/Videos
```

It prints a second command. Run that too, so that the server starts again with the folder. Exports that are running go on afterwards.

| To | Use |
| --- | --- |
| let the server also write into a folder | `./docker/folders.sh add /mnt/nas/Videos --writable`. Without it, it only reads. |
| see what is approved | `./docker/folders.sh list` |
| take a folder away | `./docker/folders.sh remove /mnt/nas/Videos`. The files stay. |

Everybody sees a folder by the last part of its path, here "Videos". The rest of the path stays on the server. A link in the folder that leads out of it is not followed. You cannot approve `/`, or a folder that contains this program and its settings. Before the script writes anything down, it lets Docker try the folder, so that one that cannot be mounted does not keep the server from starting.

### A folder on a NAS

Mount the NAS on the server itself, with a line in `/etc/fstab`. Use a folder below `/mnt`, then you need not approve anything. For example, with the option `nofail`, so that the machine also starts without the NAS:

```
nas:/volume1/media  /mnt/nas  nfs  nofail,_netdev  0  0
```

- **If the NAS is off when the server starts,** the server starts anyway. The folder is shown as "Not reachable now" until the NAS is mounted, and the server neither reads nor writes there meanwhile.
- **Once it is mounted,** it appears by itself if `/mnt` is approved, or the folder at which the NAS is mounted, here `/mnt/nas`. If you approved only a folder further inside, such as `/mnt/nas/Videos`, that one appears after `occ_compose restart server`, because Linux tells the container only about the first two. The script reminds you of this.
- **How the server knows that a disk is missing:** without its disk, `/mnt/nas` is an ordinary empty folder. What the server wrote there would fill the wrong disk and disappear once the NAS is back. So the server remembers every disk that it has seen in an approved place, and `folders.sh` tells it those in `/etc/fstab`. If you no longer have such a disk and want to use its folder as an ordinary one, rename the folder, or approve it by itself: `./docker/folders.sh add /mnt/nas --writable`.
- **A new line in `/etc/fstab`** for a disk that was never mounted while the server ran is the only thing that it cannot know. Mount the disk once before you choose a folder on it.
- **With `x-systemd.automount`** in that line, the NAS is only mounted when somebody opens the folder. Below an approved `/mnt` this works, and the server starts without the NAS. But if you approve `/mnt/nas` itself and it is off, Docker does not start the server at all, not even later. So the script refuses that. Use `nofail` instead. If the NAS is always on and you prefer to start the server by hand after a problem, add `--on-demand`.
- **After you unplugged a disk and plugged it in again,** use `occ_compose restart server` if its folder does not appear by itself.
- **Reading only** is ensured twice: by Docker, and by the server itself. If the NAS is mounted only after the server has started, Docker does not do its part until the next restart. To be sure in any case, mount the NAS with the option `ro`.

`occ_compose` is defined under [Backups](#backups). The approvals are in the file `docker-compose.folders.yml`, which updates keep. The files in approved folders are not in your backups, except for what the server itself keeps there: see [Choose where the projects are](#choose-where-the-projects-are).

## Import from the server, a NAS or a link

An admin can bring media into a project without sending it through the browser. In the open project, choose the three dots in *My Media*, then *Server, NAS and links*:

- **Choose files** or **Import folder** opens the folders that you [approved](#approve-folders-of-the-server). A folder is imported with everything below it, and its subfolders become folders in *My Media*.
- **A link** to a video page such as YouTube, or to a media file, lets the server download it: see [below](#import-from-a-link).

The progress is shown in the editor, where you can also cancel. Keep the project open meanwhile, and for a link also the window. If you import the same folder again later, only what is new is added. The server does not watch folders by itself; only the desktop app does that.

- **Files from a folder are not copied.** The project only refers to them, so a large film takes no space in the library. Do not move, rename, change or delete them, or they are missing in the project. Only of a video that browsers cannot play does the server also keep a converted copy. If the NAS is off, its media is not there until the NAS is back.
- **Files from a link are copied** into the library, like an upload.
- **Everybody in the project sees the media,** also people who are not admins. The editor shows them neither the folders nor anything else in them. An export gets the imported files too, and nothing beside them.
- **The agent of the editor** can look for media in approved folders too, and so can [other programs](REMOTE.md) with a key that has the scope `import`. A folder that contains the library itself is not offered to anybody for importing.
- **Backups** do not have the files of approved folders. Keep a copy of them, or add `--with-originals` to the [backup](HEADLESS.md#backup-and-restore). If they have moved, `media relink` finds them again.

### Import from a link

An admin can import a video from its page, for example on YouTube. Choose the three dots in *My Media*, then *Server, NAS and links*, and paste the address. On a handheld, press *Link* above the media. The server looks at the page and shows the title, the length and the size. Then choose the best quality, 1080p, 720p or only the sound. The video goes into the media of the open project, with the title as its name. A link to a media file works too, and agents can do the same.

**Only download what you own or are allowed to use.**

- **What works without waiting:** up to 1080p most sites have a file that the editor can use as it is. Better qualities often have to be converted, which takes a while.
- **What does not work:** pages that need a login, videos with copy protection, lists of several videos, and live streams. The server never logs in anywhere and uses no cookies. Vimeo, for one, asked for a login when this was written. Some sites also take a rented server for a robot and refuse it.
- **Limits:** a file can be as large as an upload, and a download may take half an hour. Whoever closes the window stops it.
- **When it stops working:** sites change often, and then the program that reads their pages, [yt-dlp](https://github.com/yt-dlp/yt-dlp), is too old. Press *Update yt-dlp* in the same window. This downloads the newest official release, compares its checksum, and tries whether it starts. If anything is wrong, the server goes on with the one that it had. The new one is kept beside the projects, so it stays after a restart, and an update of the server replaces it only by a newer one. `occ_server doctor` shows which one is in use.
- **A program of your own:** set `OPENCHATCUT_YTDLP_PATH` in the environment of the container to its path. The button then disappears.

### From a phone

*Upload from phone* in the same menu shows a code with the address of the project. Scan it with the camera of the phone, log in there and choose *Take over*, then upload photos and videos as on any other device. When it is done, take over again on the computer. Everybody who may edit the project can do this. The phone has to reach the address of the server, and has to [trust it](#5-trust-the-server) like any other device.

## Record your screen, camera and voice

The round button in the toolbar of the timeline opens the window for it, and so does the menu *⋯* of *My Media*. On a handheld it is *Record* in the media panel.

1. Choose any of *Screen*, *Camera* and *Microphone*. You see the camera and the level of the microphone before you start.
2. Press *Start recording*. For the screen, the browser asks which screen, window or tab.
3. Pause, finish or discard with the small bar at the top. *Stop sharing* in the browser finishes it too.

The recording goes to where the playhead was. The screen and the camera become two clips that move together: the camera is in the bottom right corner, and your voice belongs to it. Without a camera, your voice is in the clip of the screen.

- **The browser records, not the server.** It needs `https`, which your server has, and your permission for the camera and the microphone. Phones and tablets cannot share their screen.
- **The sound of the computer** can be recorded in Chrome and Edge: always for a tab, and for the whole screen on Windows and newer versions of macOS. Turn it on in the browser's window too.
- **Nothing gets lost.** Every second is kept in this browser at once. If the window closes, or the server cannot be reached, the editor offers the recording when you open a project again. You can also save it to your computer.

## Choose where the projects are

At first everything is on the disk on which Docker keeps its volumes. An admin can choose another folder in the editor:

1. Open *Settings*, *Storage*, *Default project location*.
2. Click *Choose folder* at *Projects folder*, open one of the places, such as **CTD Projects**, and choose the folder. You can also make a new one there.
3. Click *Move files*.

The server then restarts, copies everything, checks each copy, and only then uses the new folder. Until that is done, nobody can use the editor. The page shows how far it is and comes back by itself. Changes that somebody has not saved yet stay in that browser. Exports and other jobs have to end first. Machine keys, accounts and logins go along.

The places are those that are [approved](#approve-folders-of-the-server). If the server cannot write into the folder that you want, the editor says [what helps](#if-the-server-cannot-write-into-a-folder).

- **It makes a folder of its own** with the name `CTD Edit Studio` in the one that you chose. Do not change anything in it. For the media it is `CTD Edit Studio media`.
- **The projects cannot be on a NAS** or anything else that is reached over the network, because the database could be damaged there. The server refuses that. It has to be a disk in the server or connected to it.
- **The media can be on a NAS.** That is what people upload, what is generated, and what is converted for the browser. Choose a folder for the media only. Some shares cannot do what this needs (hard links, which many Windows shares lack), and then the server says so. If the NAS is slow, so is the editor.
- **If something goes wrong,** such as a full disk or a power cut, everything stays as it was, or the server finishes the move at the next start. Settings says why a move did not happen.
- **If the disk is missing when the server starts,** the server does not start, and says so in its log. It never begins with an empty library instead. Mount the disk, and it starts by itself. The same holds for the NAS with the media.
- **The old files stay** as a second copy, and need their space until you delete them. In the volume of Docker they are in a folder whose name begins with `moved-`. Once everything works:

  ```sh
  occ_compose exec -T server sh -c 'ls -d ~/.openchatcut/moved-*'
  occ_compose exec -T server sh -c 'rm -r ~/.openchatcut/moved-*'
  ```

  After a later move from an approved folder, look for `moved-…` in the `CTD Edit Studio` folder there, or for `CTD Edit Studio media-moved-…` beside that of the media.
- **To go back** to the disk of Docker, choose *Use the server's own disk*. Do that before you go back to a version of the program that is older than this function. `upgrade-headless.sh --rollback` reminds you.

`folders.sh remove` refuses a folder as long as the server has its files there. Backups go on as before, with the same commands. If you have set `OPENCHATCUT_DATA_DIR` or `MEDIA_DIR` yourself, that counts, and Settings cannot change it.

### A copy of the media in the cloud

In *Settings*, *Storage*, *Cloudflare R2*, an admin can enter a bucket and test it. From then on, the server copies everything in its media folder there in the background, within a minute or so: what people upload, what is generated, and what is converted. If a file is missing on the server, it is fetched from the bucket when somebody needs it. The keys are stored on the server, and no browser gets to see them.

This does not replace a backup. Not in the bucket are the projects, the accounts, finished exports, originals that only the import folder has, and files over 5 GB. When the server deletes a media file, it deletes the copy in the bucket too. What somebody deletes by hand in the media folder stays there. Use a bucket for this server alone.

## Free space on the disk

### Empty the trash

Open the *Trash* above the project list. *Delete for good* removes one project, *Empty trash* all of those that you may delete. Owners of a project may do that, and admins. An editor can only move a project to the trash and restore it. A question tells you first what is lost: the project with all its versions, its chats, its proposals and its exports on the server. Jobs and agents that still work on it are stopped first. If one of them does not stop, nothing is deleted, and you can try again a minute later.

The media of the project goes a day later, unless something else uses it. Only then is its space free. Somebody who still has the project open is told that it was deleted, and can save it as a copy during that day.

### Clean up unused media

An admin finds *Clean Up Media* above the project list. It lists the files that nothing on the server uses, with their size. The server looks through the projects of everybody, also in the trash and in saved versions, and through jobs, proposals, chats and extensions. When it is not sure, it leaves a file out. So it does with everything that is newer than a day, and after a restore or a move of the library that can be all files.

You choose what to delete, and confirm it. Right before it deletes a file, the server checks again that nothing uses it. Of a file in an approved folder only the link goes, never the original.

Neither of the two touches your backups, so they need as much space as before.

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

This makes a backup, downloads the new version and puts it in place. If the new version does not start, the old one comes back. Tell the others first: the editor does not answer for a moment, usually less than half a minute. Everything slow happens before that, while they go on working. To go back later, use `./docker/upgrade-headless.sh --rollback --web`. [More about upgrades](HEADLESS.md#upgrade-and-go-back)

An update downloads only what is new. For a change of the program itself that is about 30 MB. A version with other packages, fonts or models can bring some hundred MB. Without `--download` the server builds the new version itself, which takes much longer.

Always add `--web`, also when another guide says to run `install-headless.sh` or `upgrade-headless.sh`. If you installed with `--agent`, add that as well, also to `update-helper.sh install`.

## Backups

Make a backup every night on another disk: see [Backup and restore](HEADLESS.md#backup-and-restore). It has all projects and media, the accounts with their passwords, and who may open what. After a restore on a new server everybody has to log in again and make new [keys for their agents](#use-your-own-claude-code-with-this-server) unless you add `--keep-keys`, and somebody whom you had disabled after the backup is no longer disabled, so look at `occ_server user list`. A library that has accounts keeps its own.

A project that was deleted for good comes back, with its media, if you restore a backup from before. If the library kept its accounts, only admins see it at first: give it to the others again with `occ_server user grant`.

Not in it are the keys of providers, the sign-ins of Claude Code, Codex and Copilot, the file `.env`, the approvals in `docker-compose.folders.yml` and the certificate. Keep a copy of these two files. After a move to another server, repeat step 5.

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

## Choose the folder for projects

Do this [in the editor](#choose-where-the-projects-are). To have the settings, the keys and the generated token in a folder of your own too, instead of a volume of Docker, name it in `.env`. This is easiest on a new server:

1. Make the folder. `1000` is the user that the editor runs as:

   ```sh
   sudo install -d -o 1000 -g 1000 -m 700 /mnt/big-disk/openchatcut
   ```

2. If you have projects already, copy them into it. The old place keeps them too:

   ```sh
   docker compose -f docker-compose.headless.yml stop server
   docker run --rm -v openchatcut-headless_server-data:/from:ro -v /mnt/big-disk/openchatcut:/to busybox cp -a /from/. /to/
   ```

3. Write the folder into `.env`, and start the server with it:

   ```sh
   echo 'OCC_DATA_DIR=/mnt/big-disk/openchatcut' >> .env
   ./docker/install-headless.sh --web --reuse-image
   ```

Choose a folder on a disk of the server itself. On a network drive, the database of the projects can be damaged.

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
| `unknown shorthand flag: 'f' in -f` | Docker Compose is missing. On Ubuntu: `sudo apt-get install docker-compose-v2`. On Debian 13: `sudo apt-get install docker-compose`. |
| `permission denied while trying to connect to the docker API` | `sudo usermod -aG docker $USER`, then restart the server computer (`sudo reboot`). |
| `mismatched image rootfs and manifest layers` | `docker pull` with the tag `cache` is not the server. Use the installer: step 4. |
| `unable to find user node: no matching entries in passwd file` | The computer went off during the download, which left broken files. `./docker/pull-image.sh --forget "$(occ_compose config --images server)"` deletes them. Then use the installer again: step 4. |
| The installer says `Set OCC_WEB_HOST` | Write the address into `.env`: step 3. |
| The installer says `port is already allocated` or `address already in use` | Another program has the port: [use other ones](#change-the-address). |
| The browser says that the connection is not private | At home and in a private network: step 5. On a public domain, see the next line. |
| No connection on a public domain | `occ_compose logs --tail 50 web` says why there is no certificate. Usually the name does not lead to this server yet, or port 80 or 443 is closed. |
| No connection at home | Is the device in the same network, and not in one for guests? Does `hostname -I` still show the number in `.env`? |
| The desktop app says that the certificate has expired or belongs to another address | Use the address in `.env`, and check the clock of the device. |
| *Update server* says that I have to run something first | The helper does not run: `systemctl --user status openchatcut-update`, or [start it](#with-a-button-in-the-editor). |
| The installer says `error while creating mount source path` or `not a shared or slave mount` | An approved folder is gone or cannot be opened. Mount its disk again, or take it away with `./docker/folders.sh remove`, and run the installer again. |
| A folder is "Not reachable now" | Is its disk or NAS mounted? `ls` on the server shows it. If it is, use `occ_compose restart server`. If that does not help, the user with the number 1000 may not open it. |
| After a move of the files, the server does not start again | `occ_compose logs --tail 50 server` says what is missing, usually a disk that is not mounted. |
| An import from a link says that the site did not answer as expected | Press *Update yt-dlp* in the same window, and [try again](#import-from-a-link). |
| `502` | The service is starting or has stopped. `occ_server status` says what is wrong, and `occ_compose logs --tail 50 server` shows its last messages. |
| The link to choose a password has expired or was used | `occ_server user reset <login>` prints a new one. |
| An empty page, or an error about SSL, at another address of the server | The editor answers only at the address in `.env`. Use that one. |

`occ_compose` is defined under [Backups](#backups).

## How it is protected

Everything goes through [Caddy](https://caddyserver.com), a second container that encrypts the connection. It is the only one that others can reach, and it passes on only what is meant for the editor. The address for the operator and for the keys that you made for SSH stays closed, as without `--web`. Without a login, only one thing gets in: a program with a [key that somebody made for their own agent](#use-your-own-claude-code-with-this-server). Such a key opens nothing but the tools for agents and their files, and a wrong one is slowed down like a wrong password. The container has only the disks that Docker gives it and the [approved folders](#approve-folders-of-the-server). Passwords are stored as scrypt hashes, and sessions and links only as checksums.

With `--web` the service itself can reach the internet and your local network, because agents, generation and online media need that. Without it, [it cannot](HEADLESS.md#model-providers). An [import from a link](#import-from-a-link) only reaches the internet: every connection that it makes is checked, also after a redirect, and one to your own network is refused.

To remove the web editor and keep the service and all projects:

```sh
docker compose -f docker-compose.headless.yml -f docker-compose.web.yml rm --stop --force web
./docker/install-headless.sh
```
