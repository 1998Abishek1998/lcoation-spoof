# location-spoof

Change your iPhone's GPS location from a map on your Mac, over a USB cable.
Apps on the phone (like a driver app) see the fake location.

## One-time setup

1. Install Node 18 or newer (`node -v` to check).
2. Install pymobiledevice3:
   ```sh
   brew install pipx && pipx install pymobiledevice3
   ```
   Without Homebrew: `python3 -m pip install -U pymobiledevice3`
3. Plug the iPhone into the Mac with a cable, unlock it and tap **Trust**.
4. Turn on Developer Mode on the iPhone: Settings > Privacy & Security > Developer Mode (the phone restarts).
   If the option isn't there, run `pymobiledevice3 amfi reveal-developer-mode`.

## Every time

1. Plug in the iPhone and unlock it.
2. Run:
   ```sh
   node iphone-location.mjs
   ```
   This opens http://127.0.0.1:4646 in the browser.
3. Click **Connect**. The first time, it downloads Apple's developer disk image, which takes about a minute.
4. Click the map to move the phone there.
5. Press **Ctrl+C** in Terminal when done. The phone goes back to its real GPS.

## What the page can do

- **Move phone:** click the map, drag the blue dot, or type coordinates and click Go. Arrow keys nudge it 25 m (Shift: 250 m).
- **Plan route:** click points on the map, set the speed, then **Start driving**. Tick "Follow roads" to drive along real roads (it needs internet). Untick it for straight lines.
- **Order pin:** place a pin with a radius to see whether the phone is inside it.
- **Back to real GPS:** stops the fake location without closing the tool.
- **iOS Simulator:** switch the Device to iOS Simulator to move a running simulator instead (needs Xcode).

## Options

```sh
PORT=5000 node iphone-location.mjs           # use another port
IPHONE_UDID=<udid> node iphone-location.mjs  # pick one iPhone when several are plugged in
PMD_PYTHON=/path/to/python node iphone-location.mjs  # use a specific Python
node iphone-location.mjs --no-open           # don't open the browser
```

## If something goes wrong

- **"pymobiledevice3 isn't installed":** run the install command from setup, then click Try again.
- **"No iPhone found":** check the cable, unlock the phone, tap Trust.
- **"Developer Mode is off":** see setup step 4.
- **Tunnel error on iOS 17.0 to 17.3:** in another Terminal window run `sudo pymobiledevice3 remote tunneld`, keep it open, then click Try again. iOS 17.4 and later don't need this.
- **"Another tool is using the iPhone":** close Xcode or other location apps.
- **"Port 4646 is busy":** it's already running, or start with `PORT=4747 node iphone-location.mjs`.
- **Location didn't go back to normal:** reconnect and click Back to real GPS, or restart the iPhone.
