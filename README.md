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

The folder has to be served over HTTPS once so Safari can install it
(for example GitHub Pages). After that it runs with no signal.
Bump VERSION in sw.js whenever a file changes, or phones keep the old copy.
