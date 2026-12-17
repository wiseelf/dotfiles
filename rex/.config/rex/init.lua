-- Migrated from tmux, Ghostty and iTerm2.

-- tmux (~/.config/tmux/tmux.conf)
rex.bind("ctrl+a>ctrl+a", "pane.send_key", { key = "ctrl+a" })
rex.bind("ctrl+a>left", "session.previous")
rex.bind("ctrl+a>right", "session.next")
rex.bind("ctrl+a>shift+9", "session.previous")
rex.bind("ctrl+a>shift+0", "session.next")

-- tmux bind -r: repeat mode
rex.mode("repeat", { exclusive = true })
rex.bind("ctrl+a>r", "client.mode.enter", { name = "repeat" })
rex.bind("repeat/enter", "client.mode.exit")
rex.bind("repeat/escape", "client.mode.exit")
rex.bind("repeat/left", "session.previous")
rex.bind("repeat/right", "session.next")

-- iTerm2 (profiles Default and starship): forward delete sends ctrl+d
rex.bind("delete", "pane.send_key", { key = "ctrl+d" })
