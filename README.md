<p align="center">
  <img src=".github/images/logo.png" width="96" alt="The Infinite Archive logo">
</p>

<h1 align="center">The Infinite Archive</h1>

<p align="center">
  Your Magic: The Gathering collection, card search and deck builder in one free desktop app.<br>
  Everything stays on your PC. No account needed.
</p>

<p align="center">
  <a href="https://github.com/Zeffie-Main/the-infinite-archive/releases/latest"><b>Download for Windows</b></a> ·
  <a href="#linux-preview">Linux preview</a> ·
  <a href="#get-help">Get help</a>
</p>

![Home screen with recent decks, new sets, price changes, collection value, wishlists and trades](.github/images/home.jpg)

## Build a deck from one sentence

Type "Build a dragon deck with Miirym for $150" in the chat. The app shows what it understood, then builds a full Commander deck you can edit.

<p>
  <img src=".github/images/chat.jpg" width="27.4%" alt="The chat shows the deck it is about to build">
  <img src=".github/images/build.jpg" width="70.6%" alt="The finished dragon deck in Build mode, sorted into stacks">
</p>

- **Build mode:** see your mana, curve, bracket and tokens while you work.
- **Playtest:** draw hands and play your deck solo.
- **Explore:** look through official preconstructed decks and copy one to start from.
- **Rules check:** find out if a Commander or Modern deck is legal.

## Know what you own

Sort your cards into binders and see what they are worth. Bring your collection over from ManaBox with a CSV file.

![Six binders with their card counts and values](.github/images/collection.jpg)

- **Wishlists:** see what the cards you want will cost and which ones you already own.
- **Trades:** write down both sides of a trade and compare the prices.

## Find any card

Search by name or with Scryfall search terms, or use the filters.

![Search results for mythic red dragons](.github/images/cards.jpg)

Open a card to see its rules text, rulings, price and every printing.

![Card view of Miirym, Sentinel Wyrm with its price and five printings](.github/images/card.jpg)

## Make it yours

Pick a dark or light theme, an accent color or one of ten guild themes.

![The Home screen in Izzet, Selesnya, Rakdos and light colors](.github/images/themes.jpg)

## Install on Windows

> [!WARNING]
> Windows may show a blue window that says **Windows protected your PC**. It appears because the installer isn't signed with a paid certificate, so Windows doesn't recognize it. Only download the app from this page. The full source code is here, and each download has a `.sha256` file to check it with.

You need 64-bit Windows 11.

1. Open the [latest release](https://github.com/Zeffie-Main/the-infinite-archive/releases/latest) and download `The-Infinite-Archive-Setup-<version>.exe`.
2. Run it. If the blue window appears, click **More info**, then **Run anyway**.
3. Click through the installer, then open the app. The installer sets up the card data at the end, which takes about a minute.

The card database comes with the app. Card pictures download as you look at them.

**Coming from ManaBox?** Open **Collections**, click **Import your collection** and pick your CSV file.

<details>
<summary><b>Update or uninstall</b></summary>

**Update:** open **Settings → About → See new versions**, download the new installer and run it. Your cards and decks stay.

**Uninstall:** remove The Infinite Archive in the Windows settings under **Apps**. It asks **Also remove my data?** Choose **No** to keep your cards and decks.

</details>

## Linux preview

There is an early version for 64-bit Linux, tested on Ubuntu 22.04. A macOS version is planned.

<details>
<summary><b>Install on Linux</b></summary>

1. Open [Releases](https://github.com/Zeffie-Main/the-infinite-archive/releases) and download `The-Infinite-Archive-<version>-linux-x64.AppImage` from the newest Linux preview.
2. Make it executable and run it: `chmod +x The-Infinite-Archive-*-linux-x64.AppImage && ./The-Infinite-Archive-*-linux-x64.AppImage`
3. If it doesn't start, install FUSE 2 (`sudo apt install libfuse2` or `libfuse2t64`) or add `--appimage-extract-and-run`.

To update, download the new AppImage and use it instead of the old one. To uninstall, delete the AppImage and `~/.local/share/The Infinite Archive`, which holds your cards and decks.

Automatic managed backups only work on Windows for now. If your system blocks Chromium's sandbox, the app starts without it and writes `sandbox-skipped` in its log.

</details>

## Your data stays with you

- No accounts, no ads, no tracking and no cloud AI.
- Your cards, decks and backups are saved on your PC only, and most of the app works offline.
- The app goes online for card data, prices and pictures.
- When you open a deck's bracket, its card list goes to [Commander Spellbook](https://commanderspellbook.com/) to look for combos. You can turn that off in **Settings → Cards and decks**.

## Get help

Something broken? [Open an issue](https://github.com/Zeffie-Main/the-infinite-archive/issues/new/choose) and attach the log file:

- Windows: `%LOCALAPPDATA%\The Infinite Archive\logs\desktop.log`
- Linux: `~/.local/share/The Infinite Archive/logs/desktop.log`

Have an idea? Use **Settings → About → Send an idea** in the app.

## Credits

Card data and pictures come from [Scryfall](https://scryfall.com/), and combo data from [Commander Spellbook](https://commanderspellbook.com/). Other sources are listed in the app under **Settings → About**. Scryfall does not make or endorse this app.

The Infinite Archive is unofficial Fan Content permitted under the Fan Content Policy. Not approved/endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.

## License

Copyright © 2026 NthPhantom10. The app is free software under the [GNU General Public License v3.0](LICENSE): you may use, study, share and change it, and changed versions you share must stay under the same license. The license covers the app's own code. Magic card names, symbols, pictures and the card back belong to Wizards of the Coast.

If you like the app, you can [support it on Ko-fi](https://ko-fi.com/infinitearchive).

Want to build it yourself? Start with [CONTRIBUTING.md](CONTRIBUTING.md).
