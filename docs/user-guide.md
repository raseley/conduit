# Conduit user guide

Everything about setting up and running Conduit, in more detail than the
[README](../README.md). Jump to what you need:

- [First-time setup](#first-time-setup)
- [Running it for your group](#running-it-for-your-group)
- [Day to day](#day-to-day)
- [Troubleshooting](#troubleshooting)
- What a line in the logging channel means: 🚨 ⚠️ ✅ [alarms](#alarm-alerts),
  🔴 🟢 🔑 [push notifications](#when-push-notifications-are-down),
  🔑 [Steam sign-in](#when-the-steam-sign-in-expires), 💤 [sleep](#when-the-pc-sleeps),
  🧹 [wipes](#when-the-server-wipes)

## First-time setup

The first time Conduit runs, a setup window walks you through six steps. Each step explains
exactly what to click, so this is just what to expect. You'll need to be signed in to
Discord in your browser.

1. **Create bot.** You make your own Discord bot in the Discord Developer Portal and paste
   its token into Conduit. Conduit checks the token with Discord right away.
2. **Enable intents.** You turn on the bot's **Server Members Intent**, which lets it keep
   up with your server's members and their roles. Conduit checks this with Discord too; the
   bot can't log in without it.
3. **Invite bot.** You add the bot to your Discord server with a link that asks for just
   the permissions Conduit needs, and Conduit finds your server by itself. Unless you untick
   it, Conduit also creates a private **Conduit** category with **#conduit** for its panels
   and **#conduit-log** for its activity log. When you set Conduit up again, for example
   after **Reset configuration**, the bot is usually still in your server: Conduit shows it
   straight away, and you click **Continue** instead of inviting the bot again.
4. **Connect Steam.** You sign in with the Steam account you play Rust with, which
   registers Conduit with Rust+ the same way the phone app does.
5. **Pair server.** In Rust, join your server, press Esc, open **Rust+** and click
   **Pair with Server**. Conduit catches the pairing by itself.
6. **Finish in Discord.** The last screen lists what is left to do in Discord: give your
   roles access to the Conduit category, then run **/conduit setup** to check the roles
   (see below).

From then on, Conduit lives in the system tray.

## Running it for your group

### The Setup hub

Run **`/conduit setup`** in your Discord server to open the Setup hub. Only you see it.
From there you can:

- pick the **control channel** for the panels and the **logging channel** for the activity
  log (the wizard's #conduit and #conduit-log, or channels of your own);
- choose the **Admin roles** and **User roles** (see below);
- add cameras, post the panels afresh with **Rebuild panels**, and set up **Pushover**.
  Other devices need nothing here: pair them in-game.

Anyone with a Conduit role can run **`/conduit status`** to see which Rust servers are paired.

### Who can do what

- **User roles** can use the devices: turn switches on and off, refresh, look at and watch
  storage contents, and capture cameras.
- **Admin roles** can do all of that, plus open the Setup hub, add, rename and remove
  devices, change switch and alarm settings, and remove a server.
- **Everyone else** can see the panels (if they can see the channel) but can't press
  anything. Conduit checks every click and tells them they need a role.

Name your roles **Conduit Admin** and **Conduit** and you don't have to choose them: while
no Admin or User role is chosen, Conduit takes the role called **Conduit Admin** as the
Admin role and the one called **Conduit** as the User role (capital letters don't matter).
It looks when it starts and whenever the Setup hub opens, and never replaces roles you chose
yourself.

Your Discord server's owner and administrators can always use the Setup hub and remove a Rust
server, even before any roles are chosen, so you can't lock yourself out. They still need a
Conduit role to use the devices.

### The panels

Conduit keeps one group of messages per Rust server in the control channel: a **Server**
message (status, players and queue, your team), then **Switches**, **Alarms**, **Storage**
and **Cameras**, each in its own message once you have a device of that type. Conduit
edits these in place as things change instead of posting new ones.

Each device is one line with one button for the everyday action: **Turn on** / **Turn off**
for a switch, **Contents** for a storage monitor, **Capture** for a camera. A storage
monitor's contents are shown only to you. A camera's picture is posted in the logging channel
and mentions you (with no logging channel set, only you see it), and that camera's
**Capture** stays disabled for 30 seconds afterwards. Each message ends with a **Manage a
switch / alarm / monitor / camera…** menu for everything else: renaming, auto-off timers,
alarm loudness and paging, watching a storage monitor, and removing a device.

To turn several switches on or off with one button, put them in a switch group: open **Manage a
switch…** and choose **New group…**.

Panels only ever show what the server last reported. A switch Conduit hasn't heard from
yet shows as **Unknown** with a **Refresh** button rather than a guess, and after a click
the button shows **Waiting…** until the server confirms it. If the server connection drops,
the Server message shows 🟡 Reconnecting, then 🔴 Offline if it's still down after a minute.
Until it's back, the device buttons are disabled and alarms read "state unknown".

### The activity log

The logging channel gets a timestamped line for every button press and command (with who
did it), every device change, and your in-game team chat. These lines are **silent**: the
channel shows as unread but nobody gets a notification. These do notify:

- **Alarms**, at the level you choose per alarm: **Silent** (no notification),
  **Normal** (the default: a notification, no ping), **Active** (pings @here) or
  **Everyone** (pings @everyone).
- **Warnings that a server's alarms aren't being watched**, which ping your Admin roles (see
  [Alarm alerts](#alarm-alerts)).
- **Steam sign-in reminders** and **push notifications stopped**, both marked 🔑, which ping
  your Admin roles because someone has to act (see
  [When the Steam sign-in expires](#when-the-steam-sign-in-expires) and
  [When push notifications are down](#when-push-notifications-are-down)).

Choose a logging channel if you want alarm alerts: without one, the normal alert that names
the alarm isn't posted anywhere. The warnings, the 🔑 lines and the 🚨 backup alerts described
below go to the control channel instead.

### Alarm alerts

Conduit watches your alarms over its own connection to each Rust server. Every time an alarm
goes off, the logging channel gets a line with its name, such as **🔀 "Front door" → ON**. The
silent **→ OFF** line that follows only means the alarm has reset. Give each alarm a name in
**Manage an alarm…**; until you do, its line just says "alarm".

Two kinds of alarm can go off without a word in Discord:

- **One that isn't in the server's Alarms message**, for example because you paired it before
  you had Conduit or while Conduit was closed. Pair it again in-game.
- **One under a tool cupboard you have lost access to**, even if its line still says "quiet".
  Once you have access again, click **Rebuild panels** in the Setup hub.

Rust+ also sends a notification for each alarm, the same one your phone gets. Conduit uses it
as a backup for when its own connection to the server is down. These lines tell you about
that:

- **🚨 Rust+ alarm notification …** An alarm went off while Conduit wasn't watching. Treat it
  like any other alarm. Rust+ doesn't say which alarm it was, so the line shows the title and
  message set on the alarm in-game. It notifies at the loudest level among that server's
  alarms, but pings @here at most. If it says **delivered … late**, the alarm went off a while
  ago, so the line is silent. If it ends **(from a server Conduit hasn't paired)**, the alarm is
  on a server you removed from Conduit or never paired with it; Rust+ still sends those.
- **⚠️ … offline since …: its alarms aren't being watched.** Conduit hasn't been able to reach
  the server for a minute. It keeps trying by itself, unless a 🔑 line says the Steam sign-in has
  expired or is no longer accepted: then someone has to
  [sign in again](#when-the-steam-sign-in-expires) first. Alarms can still arrive as 🚨 lines,
  unless the line says push notifications are down too: then no alarm alert for that server
  can reach Discord. Keep Rust+ notifications on your phone for times like these.
- **✅ … back online.** The server's alarms are watched again. The line says how long they
  weren't, but not whether any went off.
- **💤 Conduit's PC was asleep …** See [When the PC sleeps](#when-the-pc-sleeps).

Just after a reconnect, one alarm can show up both by name and as a 🚨 line. Conduit would
rather tell you twice than not at all.

A server with no alarms paired gets a plain, silent 🔴 offline and 🟢 online line instead of
⚠️ and ✅.

### Pairing more devices and servers

- **A device** (smart switch, smart alarm or storage monitor): in Rust, open the device and
  choose **Pair**. Conduit adds it to the panels by itself; rename it from the **Manage a …**
  menu under its panel.
- **A camera:** click **Add camera** in the Setup hub, choose the server if you have more than
  one, and enter the camera's identifier, as set on it in-game.
- **Another server:** join it in Rust and use **Pair with Server** in the Rust+ menu, as in
  setup. Conduit adds its panels by itself and keeps the servers it already has.

Keep Conduit running while you pair: a pairing made while it is closed can be lost (see
[Troubleshooting](#troubleshooting)).

### More than one server

Conduit watches every server you pair until an admin removes it. While two or more are paired,
the heading of each **Switches**, **Alarms**, **Storage** and **Cameras** message ends with
the server's name, such as **🔔 Alarms · My Server**, and the activity log names the server when
a device changes or is paired, and in team chat.

To remove a server you've left, press **⚙ Settings** on its **Server** message, then
**🗑 Remove this server**, and confirm with **🗑 Remove**. This works while the server is
offline too. Conduit stops watching its alarms, deletes its panels and forgets its devices and
their settings. If you pair the server again later, pair its devices again as well.

### Phone alerts with Pushover (optional)

[Pushover](https://pushover.net/) is a separate app that sends alerts to your phone. Click
**Pushover…** in the Setup hub and enter your Pushover application token and user (or
group) key. Then pick an alarm in **Manage an alarm…** and set its **Paging priority**
(Low, Medium or High) for each alarm that should page you.

A 🚨 backup alert (see [Alarm alerts](#alarm-alerts)) pages too, at the highest priority among
that server's alarms, but can't say which alarm it was. One that arrives late doesn't page.

## Day to day

### The tray icon

Conduit runs in the Windows system tray. The ring on its icon shows how things are:

- **Green:** everything is connected.
- **Amber:** something is reconnecting, or needs attention soon.
- **Red:** a connection is down, or something needs fixing, such as an expired Steam sign-in.

Click the icon to open the **Status** window. Right-click it for **Status…**,
**Sign in with Steam again…**, **Start on login** and **Quit Conduit**. **Retry push
notifications now** is there too while it can help (see
[When push notifications are down](#when-push-notifications-are-down)). Closing a window
doesn't stop Conduit; use **Quit Conduit** for that.

### The Status window

It has a row for each Rust server, one for **Push notifications** (new pairings and the backup
for alarms, see [When push notifications are down](#when-push-notifications-are-down)), and
one for Discord, each saying whether it is connected. When the Steam sign-in needs attention
there is a **Steam sign-in** row and a **Sign in with Steam again** button. At the bottom:

- **Copy diagnostics** copies a report for bug reports (see
  [Troubleshooting](#troubleshooting)).
- **Reset configuration** deletes Conduit's panels from Discord and erases all its saved
  settings, sign-ins, servers and devices, then starts setup again. It asks first, and it
  can't be undone.

### Start on login

Right-click the tray icon and tick **Start on login**, and Conduit starts with Windows,
straight into the tray. Click it again to turn it off. It is off by default. If Conduit
can't save the change, the tick goes back to how it was.

You can also turn it off in Task Manager (**Startup apps**) or in Windows Settings
(**Apps** > **Startup**). Conduit leaves that as you set it, and the tick in its menu goes
away while Windows has it disabled. Turning it back on in either place works: in Task
Manager, or by ticking **Start on login** again, which turns it back on in Windows too.

### When the Steam sign-in expires

The Rust+ token from your Steam sign-in lasts about two weeks. Conduit renews it by itself
from two days before it expires. If that doesn't work, Conduit reminds you in the logging
channel (or the control channel if there is none), more often as the deadline gets closer,
and pings your Admin roles. To fix it, on the PC running Conduit, right-click the tray icon
and choose **Sign in with Steam again…**. Until it expires, everything keeps working.

### When push notifications are down

New pairings, and the backup for alarms, reach Conduit as push notifications through Google,
as they reach the phone app. While those are down, switches, panels and alarms keep working
for every server Conduit is connected to. Only new pairings and the 🚨 backup alerts stop.

The **Push notifications** row in the Status window says what is going on and whether you need
to do anything. The Setup hub shows it too.

- **listening:** all is well.
- **connecting…** or **rejected by Google · re-registering:** Conduit is sorting it out by
  itself. There is nothing to do, so no warning is posted.
- **can't reach Google · retrying** or **Google not responding · retrying:** Conduit keeps
  trying. If it lasts, check the PC's internet connection.
- **rejected by Google · sign in with Steam again:** right-click the tray icon and choose
  **Sign in with Steam again…**. Signing in fixes push notifications too.
- **rejected by Google · retrying daily, or retry now:** Google no longer accepts Conduit,
  which should be rare. Conduit tries again once a day. To try at once, click **Retry push
  notifications now** in the Status window, which then tells you how it went, or choose it from
  the tray menu. If a Steam sign-in opens, use the account your servers are paired with. If it
  keeps failing, check for a Conduit update.

In the last three cases, each **Server** message carries a small ⚠️ line saying so. The activity
log gets these lines:

- **🔴 Push notifications offline since …** There has been no connection for a minute. Conduit
  keeps retrying, so there is nothing to do. The line is silent, unless it names a server that
  is offline as well: then no alarm alert for that server can reach Discord, and the line pings
  your Admin roles (at most once every 15 minutes).
- **🔑 Push notifications stopped …** Google rejected Conduit and someone has to act. The line
  says what to do on the PC running Conduit.
- **🟢 Push notifications back …** They work again. If you tried to pair something meanwhile and
  it hasn't appeared, pair it again in-game.

### When the PC sleeps

While the PC is asleep or off, Conduit is too: the bot goes offline in Discord, buttons
don't respond, and alarms aren't watched. Keep Rust+ notifications on your phone for those
times.

When the PC wakes, Conduit reconnects to Discord, your Rust servers and push notifications by
itself. If you have alarms paired, it posts a silent line in the logging channel,
**💤 Conduit's PC was asleep …; alarms weren't watched**, with the times. An alarm that went off
during the sleep may still follow as a late 🚨 line, but at most one, and only from the last
hour. So a quiet log after a sleep doesn't mean nothing happened.

The 💤 line is only for sleep. After the PC was off or Conduit was closed, nothing says that
alarms weren't watched meanwhile, though one late 🚨 line may follow in the same way.

### When the server wipes

After a map wipe, Conduit removes the old switches, alarms and storage monitors by itself the
next time it connects to the server. A silent 🧹 line in the logging channel names each one.
What is left for you:

- Pair your new devices in-game, and set up their names, alarm levels, paging, timers and
  switch groups again.
- Remove old cameras yourself, with **Manage a camera…**.

The server itself normally doesn't need pairing again. If it stops connecting, or old devices
are still listed, pair it again with **Pair with Server** in the in-game Rust+ menu. Conduit
recognizes it, keeps its panels, and removes only the devices the server can no longer find,
again naming each one in a 🧹 line. That includes devices under a tool cupboard you have lost
access to; pair those again once you have access.

A device destroyed in a raid stays on the panel until you remove it with its **Manage** menu,
or one of these clean-ups does.

## Troubleshooting

**The bot is offline in Discord.** Check that the PC is on and Conduit is in the tray, then
open the Status window and look at the Discord row. If you reset the bot's token in the
Developer Portal, or turned off the Server Members Intent, the bot can't log in: turn the
intent back on, or use **Reset configuration** and run setup again with the new token.

**The tray icon is red and the Status window shows only a "Saved data" row.** Conduit
could not read the files it keeps its settings and sign-ins in, so it started nothing and
changed nothing. **Sign in with Steam again…** is greyed out in the tray menu meanwhile,
since a new sign-in would be saved over those files, and **Start on login** is not shown. This happens when the files were
copied from another PC or Windows account, or were damaged. If the row says to restart Conduit, quit it from the tray and
start it again first. Otherwise choose **Reset configuration** and run setup again. The
panels already in your Discord server stay where they are; Conduit removes them once it is
set up again with the same bot and channel.

**The Status window says Conduit "can't post".** The bot can't send in one of its channels.
Make sure the bot's role can see and send messages in the control and logging channels
(channel settings, **Permissions**).

**The pairing never arrives.** Make sure you are playing on the server you are pairing,
that the server has Rust+ turned on, and that Conduit is running with its **Push
notifications** row on "listening" (Status window). Then try **Pair with Server** (or the
device's **Pair**) again. If you paired while Conduit was closed or the PC was asleep, the
pairing may be lost: Google holds a missed notification for at most an hour and keeps
only the newest one, so any later Rust+ notification, such as an alarm or another pairing,
replaces it.

**A switch shows "Unknown".** Conduit hasn't heard that switch's state from the server, for
example just after a restart or a reconnect. It never guesses; press the switch's
**Refresh** button to ask the server again. If it stays unknown, the server can't reach it: you may have lost access
to the tool cupboard that covers it, or it was removed in-game.

**A camera won't capture.** Rust+ can't show cameras while the paired player is connected
to the server in-game. Disconnect from the server, then try again.

**Steam sign-in is refused.** If Facepunch's login didn't go through, try again; it is
usually temporary. If Conduit says the sign-in "may have changed" or Rust+ didn't accept
the registration more than once, click **Copy diagnostics** and include it when you report
the problem.

### Reporting a bug

Open the Status window and click **Copy diagnostics**. It copies a report to your
clipboard: Conduit's version, your Windows version, the connection status and recent log
lines. Tokens and keys are left out, but it does include things like your server's name,
so look it over before posting it publicly. Paste it into a
[new issue](https://github.com/raseley/conduit/issues/new).
