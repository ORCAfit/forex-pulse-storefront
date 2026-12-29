'use strict';
// 4xPulse MT4 Bridge — Tech Support Q&A for the website problem picker.
// Generated from the Tech Support Manual (make_support_manual.py) so the
// site and the manual carry the same words. Regenerate, do not hand-edit.
module.exports = [
 {
  "section": "1 — Before and after you buy",
  "items": [
   {
    "q": "What do I need before the Bridge will work?",
    "a": "Three things: MetaTrader 4 (MT4) from your broker, a Windows computer or a Windows server (VPS), and Chrome or Edge for the dashboard. That is the whole list — no subscription and no cloud account."
   },
   {
    "q": "What is in the package I download?",
    "a": "Four things: the dashboard (your trading desk in the browser), the middleman program (the small server file), a one-line requirements file, and the full install guide. Your robot file is NOT in the package — see the next answer."
   },
   {
    "q": "Windows or my antivirus blocked the download, or SmartScreen stopped a file. What do I do?",
    "a": "This is common with trading software and it does not mean the files are bad. On the SmartScreen prompt, choose 'More info' then 'Run anyway' for the package files you downloaded from 4xpulse.com. If your antivirus quarantined the robot (.ex4) or the server file, restore it from the quarantine list and add the C:\\4xPulse folder to the antivirus exclusions, then download a fresh copy. Only ever run files that came from your 4xPulse purchase — never a copy from anywhere else."
   },
   {
    "q": "Where is my robot file (.ex4)?",
    "a": "Your robot is built for you personally. After checkout, go to your download page and enter your MT4 account numbers — up to three. Your robot is built locked to those account numbers and emailed to you. It starts on your accounts only — that is what stops the file being passed around."
   },
   {
    "q": "I bought it as a member. Is my robot different?",
    "a": "Yes, in one way: a member's robot is licensed while the membership runs. It works to the end of the month after your last paid month, then it stops taking new signals. A fresh file arrives each month while the membership is active. Bought outright, the robot never expires."
   },
   {
    "q": "Can I use the Bridge on more than one account?",
    "a": "An owner's robot can be locked to up to 3 account numbers — enter all of them on your download page. A member's robot is locked to the account numbers they enter on their Bridge page."
   }
  ]
 },
 {
  "section": "2 — Installing the robot",
  "items": [
   {
    "q": "I put the robot file in the Experts folder but nothing happens. Why?",
    "a": "Both halves matter, and this is the mistake that stops most first tests: the robot file placed inside the Experts folder (MT4: File, Open Data Folder, MQL4, Experts), AND the robot dragged onto a chart. The file sitting in the folder does nothing by itself. Drag it onto any one chart — one chart only."
   },
   {
    "q": "The robot file is in the Experts folder but it does not show in MT4's Navigator. Why?",
    "a": "MT4 was already open when the file was copied in — it only reads the folder when it starts or when you refresh. Right-click 'Expert Advisors' in the Navigator and choose Refresh, or close MT4 and open it again. The robot then appears in the list, ready to drag onto a chart."
   },
   {
    "q": "How do I know the robot is running?",
    "a": "Two signs. On the chart: a small smiley face at the top right. In MT4's Experts tab (bottom of the terminal): the line '4xPulse Bridge Executor v3.2 init OK — watching 4xPulse_Signals' with the full folder path. If neither is there, the robot is not attached."
   },
   {
    "q": "Does the chart timeframe matter? Which pair's chart?",
    "a": "Neither matters. The robot reads no candles — it checks its mailbox folder twice a second. Attach it to ONE chart on any pair and any timeframe (M1 is the usual choice). Keep that MT4 running and keep AutoTrading switched on."
   },
   {
    "q": "MT4 says the robot was removed or will not start. What now?",
    "a": "Check the Experts tab line. 'LICENCE EXPIRED' means a member file past its date — the new month's file replaces it. A wrong-account message means the robot was built for different account numbers: it only starts on the accounts it was made for. Send support the account number you are using and we will check it against the build."
   },
   {
    "q": "The robot is on the chart but it never trades, and the smiley looks wrong. What is off?",
    "a": "The robot's own permission tick. Right-click the chart, Expert Advisors, Properties, the Common tab: 'Allow live trading' must be ticked — without it the robot watches but cannot place a single order. Also check the AutoTrading button on MT4's top toolbar is on (green). With both on, the chart smiley is a smile; anything else means one of the two is off."
   },
   {
    "q": "Do I need to compile anything?",
    "a": "No. You receive a finished .ex4 file. Compiling is our side, never yours."
   }
  ]
 },
 {
  "section": "3 — Installing the middleman (the server program)",
  "items": [
   {
    "q": "What is the middleman, in plain words?",
    "a": "A small program that carries your order from the dashboard to the robot's mailbox folder. The dashboard writes nothing into MT4 directly: the dashboard sends the order to the middleman, the middleman drops a small note in the mailbox folder, and the robot — checking that folder twice a second — reads the note and places the trade."
   },
   {
    "q": "The server file flashes and closes when I double-click it. Why?",
    "a": "Never double-click the .py file. It is started from a Command Prompt window, and it needs two things first (next answers). A flash-and-close means it stopped at its first step — most often Python's Flask piece is not installed yet."
   },
   {
    "q": "It says 'No module named flask'. What do I do?",
    "a": "Install the package's requirements once, in a Command Prompt: python -m pip install -r requirements.txt — run it from the folder holding requirements.txt, or point the line at the full path. 'Requirement already satisfied' is fine — it means it was already there."
   },
   {
    "q": "How do I set the secret and start the middleman?",
    "a": "In ONE Command Prompt window, in this order: first the set line — set 4XPULSE_BRIDGE_SECRET= followed by your own secret (at least 16 characters, no spaces around the equals sign). Press Enter; the prompt just comes back — that is correct. Then, in the SAME window, start the program: python C:\\4xPulse\\server\\4xPulse_bridge_server.py (your own folder path if you placed it elsewhere). It answers: '4xPulse Bridge listening on http://127.0.0.1'. (The middleman runs on port 80, the standard web port, so its addresses are written with no port number — that is deliberate, see the error 5200 answer in section 4.) Or skip the set line for good: put the secret on the SECRET_KEY line inside the server file itself (guide Part 3) and it is set at every start."
   },
   {
    "q": "It says the secret is not set, but I set it. Why?",
    "a": "The set lives only in the window where you typed it. Close that window and it is forgotten. Set it again in the window you are starting from — set first, start second, same window. (The guide's Part 3 also shows the permanent way: putting the secret inside the server file itself.)"
   },
   {
    "q": "The middleman says 'set a secret key' and will not start at all.",
    "a": "That is the middleman protecting itself: no usable secret is set, so it refuses to run. It happens when the server file still holds the placeholder on its SECRET_KEY line and no set line was typed. Fix: open the server file in Notepad, put your own secret (at least 16 characters) on the SECRET_KEY line, save, and start again — or use the set line in the same window before starting. The dashboard file must hold the same secret, or the middleman will start and then refuse every order with a 403."
   },
   {
    "q": "Can I close the Command Prompt window once it is running?",
    "a": "No — keep that window OPEN the whole time you run the bridge. The middleman lives inside that window; close it and the middleman stops, the dashboard drops back to offline, and a secret set in that window is forgotten. Minimise it, do not close it. This holds on a server too. (Running it as a service is the way out — guide Part 4.)"
   },
   {
    "q": "It says 'can't open file … no such file or directory'.",
    "a": "The path is wrong, not the file. The file name is 4xPulse_bridge_server.py — bridge BEFORE server; the flipped name is the usual slip. The never-fail method: type python and a space in the Command Prompt, then drag the server file from its folder into the window — the exact full path pastes itself — then press Enter."
   },
   {
    "q": "My computer cannot find Python at all.",
    "a": "Install Python from python.org and tick 'Add Python to PATH' during setup, then open a fresh Command Prompt. The middleman needs Python before anything else can start."
   }
  ]
 },
 {
  "section": "4 — The dashboard",
  "items": [
   {
    "q": "How do I open the dashboard?",
    "a": "Double-click the dashboard file in the C:\\4xPulse\\dashboard folder — it opens as a page in Chrome or Edge. No page server is needed. Use Chrome or Edge: the no-server mode needs their folder access, and they are the browsers the dashboard is proven in."
   },
   {
    "q": "The dashboard says Bridge Offline. What do I check?",
    "a": "In order. 1: Is the middleman running? Its Command Prompt window must be open and showing the listening line — if not, start it (set the secret first, same window). 2: Open http://127.0.0.1/ping in the browser — it should answer that the bridge is online. 3: If the middleman started after you opened the page, reload the page. 4: If you edited the dashboard file (the secret), save it and reload the page after editing."
   },
   {
    "q": "MT4 shows error 5200, or my EA says 'bridge not reachable'.",
    "a": "The address it is sending to carries a port number, and MT4 refuses any address with a port in it — error 5200 happens before anything leaves MT4. The bridge runs on port 80, so every bridge address is written WITHOUT a port: the dashboard uses http://127.0.0.1/signal, and an EA inside MT4 sends to http://localhost/signal. Take the port (a colon and digits, like :5000) out of the address. Then check MT4's whitelist: Tools, Options, Expert Advisors — 'Allow WebRequest for listed URL' must hold http://localhost exactly, no port on it. If you just added that line, remove and re-attach the EA before testing again."
   },
   {
    "q": "I replaced a file (or edited one) and nothing changed.",
    "a": "Two halves, same trap. The middleman: a running program never re-reads its file — replacing the server file changes nothing until you RESTART the middleman (close its window, start it again). The dashboard: an already-open page reconnects by itself when the middleman restarts and shows 'online', but it is still running the OLD page — reload it (Ctrl+R) after replacing the dashboard file. A swap without the restart and the reload has not really happened."
   },
   {
    "q": "Where does my secret go on the dashboard?",
    "a": "There is no secret box on the page. The secret goes into the dashboard FILE itself: open the dashboard file in Notepad, find the Bridge settings block near the top, and replace PASTE_YOUR_SECRET_HERE on the secretKey line with your secret — keep the quote marks. Save the file, then reload the page."
   },
   {
    "q": "The dashboard was online and went offline again. Why?",
    "a": "Something stopped the middleman: its window was closed, the computer slept or restarted, or the server session ended. Restart it the Part 3 way — set, then start, same window — and reload the dashboard page."
   }
  ]
 },
 {
  "section": "5 — Sending orders",
  "items": [
   {
    "q": "Where are the BUY and SELL buttons?",
    "a": "At the BOTTOM of the Send Order panel — below the D1 signal level boxes and below the 'Ask me to confirm before sending' tick. BUY, SELL and CLOSE PAIR sit together there."
   },
   {
    "q": "What is the difference between the level boxes and the pip boxes?",
    "a": "Two ways to give the robot your stop and targets. Level boxes (entry, stop loss, TP1–TP3) are exact prices — use them when a signal hands you the levels. The pip boxes are distances from the current price. If a level box has a price in it, the price wins over the pips. Leave the level boxes blank for a plain pip-based order."
   },
   {
    "q": "I set two targets. What happens?",
    "a": "The robot splits your lots across the targets — one order per target, all sharing the same stop. 0.02 lots with two targets places two orders of 0.01. With 0.01 lots there is only one piece, so it places one order at the first target."
   },
   {
    "q": "I sent an order and it shows as a pending order, not a trade. Is that right?",
    "a": "Yes, when your entry price sits away from the market price. The robot places a pending order at your entry (a limit or stop order, whichever fits the side), and it fills if the price reaches it. That is the plan working as designed — the D1 Starter uses exactly this."
   },
   {
    "q": "CLOSE PAIR did not close my order. Why?",
    "a": "CLOSE PAIR closes OPEN trades. It cannot cancel a pending order — no close command can. Delete a pending order by hand in MT4: Trade tab, right-click the order, Delete Order."
   },
   {
    "q": "The panel refused my levels. Why?",
    "a": "The levels are on the wrong side. For a BUY the stop sits below the entry and the targets above; for a SELL the stop sits above and the targets below. The panel checks before sending and will not send a wrong-side plan. Read the direction off the loaded boxes: stop below the entry means the plan is a BUY; stop above means a SELL."
   },
   {
    "q": "What does the D1 Starter do, step by step?",
    "a": "It builds today's plan from yesterday's closed daily candle. 1: Open the pair's D1 chart, press Ctrl+D (Data Window), and read the last CLOSED candle's open, high, low and close. 2: Type those four into the D1 Starter boxes; leave the stop buffer at 5. 3: Read the TODAY'S PLAN line — direction, entry, stop, both targets, risk in pips. 4: Press LOAD PLAN — the page scrolls up to the Send Order panel by itself and the four levels land in the boxes. 5: Set your lots. 6: Press the plan's direction (BUY or SELL) at the bottom of the Send Order panel."
   },
   {
    "q": "How does the 20-Pip Target panel size my trade?",
    "a": "Type your account balance, your risk per trade (0.5% is the standard), and the pip value per 1.00 lot (10 for most pairs). USE THIS SIZE sets the lots for a 20-pip target with a 10-pip stop, and loads those into the Send Order panel. Then record the day honestly: TARGET HIT, STOP HIT or STILL OPEN."
   },
   {
    "q": "The robot placed only part of my order and the Experts tab shows error 134.",
    "a": "Error 134 is the broker saying there is not enough free margin for that part. It is a broker answer, not a bridge fault — the robot sent both parts. Close or fund as you decide; the part that placed is a normal order with its stop and target on it."
   },
   {
    "q": "My signal is waiting — it says 'waiting for your decision'. Where do I approve it?",
    "a": "That is the bridge working as designed. A signal sent from MetaTrader (for example by your own EA) does not trade straight away: the bridge holds it, and it appears on the dashboard under PENDING SIGNALS — WAITING FOR YOUR DECISION, with its entry, stop loss and take profits shown. Press RELEASE and the robot trades it — its clock restarts at the moment you release, so a signal never goes stale while it waits. Press DISCARD and it is deleted, nothing trades. Signals you send from the dashboard itself (BUY / SELL / CLOSE PAIR) are not held — there, you are already the one pressing send. If the pending list stays empty while your EA says it sent, the dashboard page is probably the old one: reload it (Ctrl+R)."
   },
   {
    "q": "How do I set the lot size for a trade?",
    "a": "It depends on how the signal reaches your Bridge. Sending from the dashboard: type the size in the LOTS box in the send panel before you press send - the dashboard remembers the last size you used, and the confirm box shows the pair and the lot size before anything goes out. A signal that arrives in your Bridge: the size comes with the signal and shows on the pending card, next to Release and Discard. It cannot be changed on the card - Release sends exactly the size shown. Either way, the robot splits the total across your take profits, one order per target, and never places a single order bigger than your broker's own maximum for that pair."
   },
   {
    "q": "What is the biggest lot size the Bridge allows - and can I change it?",
    "a": "The limit starts at 200.00 lots. It is guarded in two places, so an oversized trade cannot slip through: the dashboard has its own cap and the server has its own cap, and a size has to pass both. To change it: open the server file, find the line that starts MAX_LOTS, change the number, save, and restart the server window. Then open the dashboard file, find the line that starts maxLots, change it to the same number, save, and refresh the dashboard page. If a size above the limit is ever sent, the Bridge refuses it and nothing is traded - the dashboard tells you 'Lots above the safety cap.'"
   }
  ]
 },
 {
  "section": "6 — The broker clock ('Too old, deleting')",
  "items": [
   {
    "q": "The Experts tab says 'Too old, deleting' and nothing trades. What is that?",
    "a": "The robot deletes any note older than its age limit (MaxSignalAgeMs, standard 60000 — sixty seconds) so a stale order can never fire late. The catch: the robot judges the note's age against the BROKER's clock, not your computer's clock. If your broker's clock runs ahead of your computer — common on a server — a brand-new note looks hours old and gets deleted. The fix is the broker-clock step, next answers."
   },
   {
    "q": "How do I work out the setting?",
    "a": "1: In MT4 press Ctrl+M (Market Watch) and read the broker time at the top. Compare it with your computer's clock and work out the whole hours the broker is AHEAD. 2: The setting is (hours ahead × 3,600,000) + 600,000. One hour ahead: 4,200,000. Two hours: 7,800,000. Three hours: 11,400,000. 3: If the broker is NOT ahead of your computer, leave the setting at 60000."
   },
   {
    "q": "Where do I set it, and how do I prove it landed?",
    "a": "Right-click the chart carrying the robot, Expert Advisors, Properties, the Inputs tab — set MaxSignalAgeMs, click OK. The robot restarts. PROVE it in the Experts tab: the 'inputs:' line prints the value it is actually running — read it digit by digit. 7,000,000 is NOT 7,800,000; a dropped digit is exactly what this check catches."
   },
   {
    "q": "Does a bigger age setting make old orders dangerous?",
    "a": "It widens the window a note stays valid, so treat it with respect: it exists to cancel out the broker's clock offset, not to keep stale orders alive. Send a test, watch it execute, and never leave an old note sitting in the mailbox — a note the robot has not read yet will still trade inside the window."
   }
  ]
 },
 {
  "section": "7 — Licence questions",
  "items": [
   {
    "q": "My robot stopped taking new signals but my trades are still open. What happened?",
    "a": "That is a member licence reaching its date — or, on any file, the robot being removed from the chart. Expiry stops NEW signals only. Open trades keep the stop and target your broker already holds; nothing is left unprotected. Members: your fresh file for the new month replaces the old one — same Experts folder, re-attach to the chart."
   },
   {
    "q": "The robot warns the licence is ending soon. Do I need to do anything?",
    "a": "The robot prints a warning 7 days before a member file's date. Members in good standing receive the next file automatically through the site — swap it in when it arrives. Owners never see this warning; an owner's file does not expire."
   },
   {
    "q": "I changed broker or account. Does my robot still work?",
    "a": "The robot runs only on the account numbers it was built for, so a new account needs a re-issue. Send support your new account number (owners: up to 3 numbers on one file) and the replacement is compiled and emailed. Your old file keeps working on the old account."
   },
   {
    "q": "Can I share my robot file with a friend to try?",
    "a": "It will not start on their account — the account lock is the point. It also breaks the licence. A member file shared the same way refuses twice over: wrong account, and it expires monthly."
   }
  ]
 },
 {
  "section": "8 — Running it on a server (VPS)",
  "items": [
   {
    "q": "Can I copy my whole 4xPulse folder from my laptop to the server?",
    "a": "Yes — copy the whole folder to the server's C drive; it is the fastest way to move. Two things do NOT travel with the copy: the robot still has to be installed into the SERVER's MT4 the normal way (Experts folder, then onto a chart), and the server is its own computer — its own Python, its own Flask, its own secret set in its own Command Prompt."
   },
   {
    "q": "The server says 'Requirement already satisfied' when I install Flask.",
    "a": "That means Flask was already on that machine. Nothing is wrong — carry on to setting the secret and starting the middleman."
   },
   {
    "q": "I closed my remote session and the bridge stopped. Why?",
    "a": "Disconnecting leaves everything running; LOGGING OFF ends your session and stops the middleman with it. Disconnect, do not log off. And the Command Prompt window rule holds on a server too: the window stays open while the bridge runs."
   },
   {
    "q": "The mailbox folder is under a different user on the server. Is that normal?",
    "a": "Yes — on a server, MT4 often runs under the Administrator account, so the mailbox sits under that user's folders. Trust the robot, not memory: the Experts tab prints the exact watch path it is using, and that printed path is the folder the dashboard's no-server mode must point at."
   },
   {
    "q": "My server MT4 is my live account. Can I run the install test?",
    "a": "Our standing advice: do NOT send test trades on a live account. Install everything, prove the dashboard shows Bridge Online, and run the first send on a demo account. If you choose to test live anyway, use the smallest size your broker allows (0.01 on most) with a stop and target set, and close it straight away."
   }
  ]
 },
 {
  "section": "9 — General",
  "items": [
   {
    "q": "What is the mailbox I keep hearing about?",
    "a": "A folder named 4xPulse_Signals in MT4's shared Common Files area. The middleman (or the browser, in no-server mode) writes a small order note into it; the robot reads the note, places the trade, and removes the note. You never work in it day to day. It matters at setup — the browser must point at that exact folder in no-server mode — and in troubleshooting: a note sitting unread means the robot is not attached or AutoTrading is off."
   },
   {
    "q": "What is no-server mode, and when would I use it?",
    "a": "Server mode uses the middleman program. No-server mode cuts it out: in Chrome or Edge, set BRIDGE MODE to NO SERVER — DIRECT FOLDER and connect the browser to the 4xPulse_Signals folder once; sends then write the note directly. The folder sits under a hidden folder (AppData), so the picker cannot always click down to it — paste the full path from the robot's Experts line instead. Server mode is the proven standard; no-server is the alternative on the same machine as MT4."
   },
   {
    "q": "The dashboard sent but the robot rejected it — 'Invalid signature' / 403.",
    "a": "The two secrets do not match. The secret lives in exactly two places: the server (the set line, or inside the server file) and the dashboard file's secretKey line. Make them the same secret, character for character, restart the middleman, and reload the dashboard page. Support will never ask you what the secret is — only whether the two places match."
   },
   {
    "q": "Does the Bridge place trades by itself, or follow signals automatically?",
    "a": "No. The Bridge executes only what you send from the dashboard — your levels or the D1 Starter's plan, when you press BUY or SELL. With 4xPulse, the day's D1 signal hands you the entry, stop and targets; you load them into the Bridge and send them exactly as given. Nothing trades on its own."
   },
   {
    "q": "Will it work on a Mac?",
    "a": "MT4 and the middleman are Windows-side. Mac users run the Bridge on a Windows VPS — the dashboard itself opens in any modern browser, including on the Mac, once the server side is reachable on the same machine setup the guide describes."
   },
   {
    "q": "My question is not in this manual. What now?",
    "a": "Use the Tech Support button on 4xpulse.com — name, email, and where things stopped (a photo of the Experts tab line helps more than anything). We get back to you within 24 hours."
   }
  ]
 }
];
