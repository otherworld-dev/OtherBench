# Phone tabs

Below 640px wide (a phone held upright, in the Android app or any browser) tabs work as they do in Firefox on Android, in place of the desktop tab strip.

- **Every opened chat is a tab.** Opening one from the Chats screen, a notification, a search or a link adds a tab, or goes to the one it has; the chat on show before is never replaced. App homes, project pages and files are tabs too. The screen never splits. On a wider window nothing changed: a chat opened from the list is a preview until it is kept (`shownOnPhone` in `packages/web/src/state/store.ts`).
- **The top bar** (`panes/PhoneBar.tsx`) has the Chats screen's button, the open chat's title with its app over it, how many things need you, and how many tabs are open. Swiping along the title goes to the next or previous tab. Holding or tapping it opens the chat's menu; Rename there edits the title in the bar.
- **The Tabs screen** (`views/PhoneTabsView.tsx`), opened by the count, lists Chat's tabs, then Code's, or only a showing tab set's. Tap one to go to it; ✕ or a sideways swipe closes it, with Undo. + starts a chat, in the open chat's app if it has one. ⋮ has Close Done tabs and Close all tabs. Back or × returns to the chat. A chat under this screen isn't marked read.
- **Closing** the tab on show goes to the next in the list, else the one before, across Chat and Code. With none left the Chats screen opens. Archiving or deleting a chat closes its tab the same way.

The tabs are the ordinary ones, kept per device in each side's pane state; `state/phoneTabsModel.ts` lists and closes them across the two. Searching while a tab set shows still adds to the set, as its search box says. A phone turned sideways is wider than 640px and shows the ordinary strip with the same tabs. On a phone Back also closes an open menu or a confirm question.
