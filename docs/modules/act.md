# Act module

Id `act`, page `/act` ("Phone"). Takes actions for the owner and controls the Android phone.

## Action adapters

| Adapter             | Does                                                                                                                                           | Approval |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `mac.task`          | One screen-assistant turn (`HERMES_ASSISTANT`) with the instruction (Safari, LINE, WhatsApp, any Mac app; never Chrome).                       | Always   |
| `line.send`         | Sends exactly the given text to one LINE contact by name.                                                                                      | Always   |
| `whatsapp.send`     | Same, on WhatsApp.                                                                                                                             | Always   |
| `phone.sms`         | SMS from the Android SIM through an adb content provider.                                                                                      | Always   |
| `ubereats.browse`   | Builds an Uber Eats cart in Safari without ordering; returns a `ubereats.checkout` follow-up with the cart and a ceiling of the total plus 5%. | Never    |
| `ubereats.checkout` | Places the order only if the cart matches and the total is at most `maxTotal`.                                                                 | Always   |
| `reminders.add`     | Apple Reminders, default or named list, optional due time.                                                                                     | Never    |
| `calendar.add`      | Apple Calendar, first writable calendar; end defaults to start plus one hour.                                                                  | Never    |

The Mac has one screen, which other programs on the host use too. With `SCREEN_QUEUE` set to the `screenctl` command, each Hermes turn waits its turn in that queue (messages first) and its time budget starts once it has the screen.

Hermes runs as `$HERMES_ASSISTANT chat --query-file <file> -Q --run-budget <s> --source tool`. The instruction is written to a temp file, so no shell reads it. Every instruction carries the profile's rules: Safari only, never quit LINE or WhatsApp, do only the task, report at the end.

AppleScript values are passed as `osascript` argv items; dates as numeric parts in local time (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`).

## Phone tools (MCP)

`phone_status`, `phone_screen` (PNG at most 1080 px tall plus `scale` to real pixels), `phone_tap`, `phone_swipe`, `phone_type` (printable ASCII), `phone_key` (back, home, enter, recents, power, wake, delete), `phone_launch`, `phone_apps`.

The device is `PHONE_SERIAL` from `.env`, else the only attached device. Every `adb shell` argument is single-quoted for the phone's shell.

## Routes

- `/act`: phone status, live screenshot (tap to refresh), recent actions, action kinds with approval rules, link to the ws-scrcpy remote.
- `/act/screen.png`: current screenshot.

## Owner setup

- Phone on USB with debugging authorized.
- Log in to ubereats.com in Safari on the host Mac with a default delivery address.
- Allow the Reminders and Calendar automation prompts on the host Mac on first use.

## LINE

LINE for Mac logs out when it quits unless "Auto login" (自動ログイン) is checked on its login screen. With it checked, LINE can be quit and reopened freely.
