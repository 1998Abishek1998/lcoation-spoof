# Plan: run the location changer from a server over VPN

**Goal:** control the iPhone's simulated location from the phone app, with no laptop running.

```
Phone app ──Tailscale──> Linux server (script) ──Tailscale──> iPhone location service
```

**Status:** nothing here is proven on iOS 27.0.1 yet. Phase 1 decides whether the rest is worth doing, so don't rent a server before it passes.

| Phase | What | Who | Done |
|---|---|---|---|
| 1 | Prove it works, using the Mac | You | [ ] |
| 2 | Add VPN support to the script | Claude | [ ] |
| 3 | Set up the Linux server | You | [ ] |
| 4 | Move the pairing and the script | You | [ ] |
| 5 | Run it permanently | You | [ ] |
| 6 | Final check | You | [ ] |

In the commands, replace:

- `PHONE_IP`: the iPhone's Tailscale address (`100.x.x.x`)
- `SERVER_IP`: the server's Tailscale address (`100.x.x.x`)
- `USER`: your login name on the server (a normal user, not root)

---

## Phase 1: prove it works with the Mac

1. Install Tailscale on the Mac (tailscale.com/download) and the iPhone (App Store). Sign in to the same account on both, with two-factor login on that account.
2. Plug in the iPhone, unlock it, run `node iphone-location.mjs` and click **Connect**. This loads Apple's developer image. Press Ctrl+C once it connects.
3. Pair over Wi-Fi, with the Mac and iPhone on the same network:

   ```sh
   pymobiledevice3 remote pair-host --name location-server
   ```

   On the iPhone, open **Settings > Developer > Paired Macs**, tap **location-server** and enter the code shown in Terminal.

   > Use this instead of `lockdown remotepairing --pair`. Only a `pair-host` record stores the host ID, which it needs to work on another computer. If you already ran the other command, run this one too. It replaces the record.

4. Unplug the cable. With the phone unlocked and **on Wi-Fi**, run:

   ```sh
   pymobiledevice3 developer dvt simulate-location set --remotepairing-host PHONE_IP -- 27.7154 85.3123
   ```

   Apple Maps should show Thamel. Press Ctrl+C to stop.

5. Turn **Wi-Fi off** on the iPhone, keep Tailscale on, and run the same command.
6. Run it once more on mobile data. Lock the phone for 10 minutes, then check that the location is still fake.

**Continue only if steps 4 and 5 both work.**

| Result | What to do |
|---|---|
| 4 and 5 work | Go to phase 2 |
| 4 works, 5 fails | iOS needs Wi-Fi for this. A server only helps while the phone is on Wi-Fi |
| 4 fails | Stop and look at the error. Fallback: a test mode inside the driver app |
| 6 fails | Usable, but expect to reconnect after the phone has been locked |

## Phase 2: add VPN support to the script

Changes to `iphone-location.mjs`:

- [ ] `IPHONE_HOST=PHONE_IP`: connect to the phone at this address instead of looking for a cable.
- [ ] `LISTEN_HOST=SERVER_IP`: accept connections only on the Tailscale address, and use it in the QR link.
- [ ] Reconnect automatically when the VPN drops, then restore the last location.
- [ ] Error messages that fit VPN use, such as "Is Tailscale on?"

Test on the Mac first, with the cable unplugged:

```sh
IPHONE_HOST=PHONE_IP node iphone-location.mjs --phone
```

**Done when:** Move, Route and Back to real GPS all work from the phone app on mobile data.

## Phase 3: set up the Linux server

Any small VPS should do (1 GB RAM, Ubuntu 24.04). Choose a region near you, because every update travels to the server and back.

1. Install the tools on the server:

   ```sh
   sudo apt update && sudo apt install -y nodejs pipx rsync
   pipx install pymobiledevice3==11.71.0    # same version as the Mac
   node -v                                  # needs 18 or newer
   ```

2. Install Tailscale using the Linux instructions at tailscale.com/download, then:

   ```sh
   sudo tailscale up
   tailscale ip -4                          # this is SERVER_IP
   ```

3. In the Tailscale admin page, turn off key expiry for the server and the iPhone. Otherwise the connection stops when the key expires.
4. From the Mac, check that `ssh USER@SERVER_IP` works. **Don't continue until it does, or the next step can lock you out.**
5. Block everything except Tailscale:

   ```sh
   sudo ufw default deny incoming
   sudo ufw allow in on tailscale0
   sudo ufw enable
   ```

## Phase 4: move the pairing and the script

1. On the Mac, find the pairing record:

   ```sh
   find ~/.pymobiledevice3 ~/.local/share/pymobiledevice3 -name 'remote_*.plist' 2>/dev/null
   ```

2. Copy it to the server. Use the path printed above:

   ```sh
   ssh USER@SERVER_IP 'mkdir -p -m 700 ~/.pymobiledevice3'
   scp "PATH_FROM_STEP_1" USER@SERVER_IP:.pymobiledevice3/
   ssh USER@SERVER_IP 'chmod 600 ~/.pymobiledevice3/remote_*.plist'
   ```

   > This file is a key to your phone. Never commit it, email it or put it in cloud storage.

3. Copy the project:

   ```sh
   cd /Users/abishektimsina/Desktop/practise/location-change
   (cd phone-app && npm install && npm run build)
   rsync -a ./ USER@SERVER_IP:location-change/
   ```

4. On the server, repeat the phase 1 test. Stop the script on the Mac first, so the two don't compete for the phone:

   ```sh
   ~/.local/bin/pymobiledevice3 developer dvt simulate-location set --remotepairing-host PHONE_IP -- 27.7154 85.3123
   ```

**Done when:** Apple Maps shows Thamel with the Mac turned off.

## Phase 5: run it permanently

1. On the server, create `/etc/systemd/system/location.service`:

   ```ini
   [Unit]
   Description=iPhone location changer
   After=network-online.target tailscaled.service
   Wants=network-online.target

   [Service]
   User=USER
   WorkingDirectory=/home/USER/location-change
   Environment=IPHONE_HOST=PHONE_IP
   Environment=LISTEN_HOST=SERVER_IP
   ExecStart=/usr/bin/node iphone-location.mjs --phone
   Restart=always
   RestartSec=5

   [Install]
   WantedBy=multi-user.target
   ```

2. Start it and get the phone link:

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now location
   sudo journalctl -u location -n 60 --no-pager -o cat
   ```

3. Scan the QR code, or open the link on the iPhone. Then **Share > Add to Home Screen**. Delete the old icon, which points to the Mac.

## Phase 6: final check

With the Mac off and the iPhone on mobile data:

- [ ] The phone app opens and connects
- [ ] Move works, and the driver app sees the new location
- [ ] A 10-minute route runs while the driver app is open
- [ ] It recovers after turning Tailscale off and on
- [ ] It recovers after `sudo reboot` on the server
- [ ] It recovers after restarting the iPhone (if not, repeat phase 1 step 2)
- [ ] Back to real GPS works
- [ ] `http://<server public IP>:4646` does **not** open with Tailscale off

---

## Security

- The pairing record gives deep access to the phone. Use a server only you control, with nothing else on it.
- Never open port 4646 or 49152 to the internet.
- The phone link contains a secret key. To replace it, delete `~/.iphone-location-key` on the server and restart the service.

**If the server is hacked or you stop using it:**

1. Remove the server in the Tailscale admin page.
2. On the iPhone, remove **location-server** under **Settings > Developer > Paired Macs**.
3. Delete the server.

## Known limits

- iOS normally runs one VPN at a time, so Tailscale has to be the active one.
- An iOS update can break this. Update `pymobiledevice3` on the server, and pair again if needed.
- iOS can mark the location as simulated (`isSimulatedBySoftware`), and apps can check for that.
- Use it for testing your own app. Fake GPS on someone else's driver platform breaks its rules and can get the account banned.
