# Lor Health phone app

An offline web app for iPhone and Android (install from Safari on iPhone, from
Chrome on Android; the instructions in the app follow the phone). Everything is stored on the phone. The app
makes no network requests except loading its own files, and entries reach the
PC only through a locked file you send yourself.

Files: index.html, style.css, app.js, sw.js (offline cache), manifest.webmanifest,
icons, foods.json (built by scripts/build_mobile_foods.py from the bundled food pack).

**Say it** (the wide button at the top) takes free words: tap the microphone on
the iPhone keyboard and talk ("two eggs and toast for breakfast, took my
metoprolol, headache about a 4"). The note is saved as one entry of type
`say`, with the time it was said. The phone does not interpret it. The PC reads
it into meals, doses, symptoms and so on, and shows each one with the words it
came from before anything is imported. On iPhones that can, Apple does keyboard
dictation on the phone itself; this app never sends the words anywhere.

**Send to PC** shares the locked file through the phone's share menu. Chrome on
Android only shares certain file types, so there the same locked bytes are
shared as a `.lhp.txt` text file; the PC reads both. Quick Share (Android to
Windows) sends it over the local network with no cloud. On the PC, set
Phone > Inbox folder to where files arrive and the app picks them up itself.

**Not sent yet** (on the Send to PC tab) lists every entry made on this phone
that has never gone to the PC, newest first, with a tick box each. **Select
all** and **Delete selected** remove several at once, after a confirmation and
with Undo; they are never sent. Changes to entries already on the PC are only
counted there, and are changed or deleted from the day they are on. The tab
also shows the app's version, to check that an update has arrived.

The folder has to be served over HTTPS once so Safari can install it
(for example GitHub Pages). After that it runs with no signal.
Bump VERSION in sw.js whenever a file changes, or phones keep the old copy.

**Periods (1.4.0).** Tick *Track periods* on the Send to PC tab (or load the PC's
set-up file with Reproductive health turned on) and a **Period** button appears on
Today. Log the day a period starts, with flow and any symptoms; the days after are
optional. They go to Reproductive health on the PC, which works out each start and
the usual cycle, and stay out of reports unless that section is ticked there.
