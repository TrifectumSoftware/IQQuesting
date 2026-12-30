package betterquesting.commands.admin;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import net.minecraft.command.CommandBase;
import net.minecraft.command.ICommandSender;
import net.minecraft.server.MinecraftServer;

import betterquesting.commands.QuestCommandBase;
import betterquesting.remote.RemoteQuestManager;

public class QuestCommandQuests extends QuestCommandBase {

    private static final List<String> SUBS = Arrays
        .asList("status", "pull", "push", "pair", "login", "check", "apply", "rollback");

    @Override
    public String getCommand() {
        return "quests";
    }

    @Override
    public String getUsageSuffix() {
        return "<status|pull|push [message]|pair <code> [name]|login <token>|check|apply|rollback>";
    }

    @Override
    public boolean validArgs(String[] args) {
        if (args.length < 2 || !SUBS.contains(args[1].toLowerCase())) return false;
        String sub = args[1].toLowerCase();
        if (sub.equals("pair")) return args.length >= 3;
        if (sub.equals("login")) return args.length >= 3;
        return true;
    }

    @Override
    public List<String> autoComplete(MinecraftServer server, ICommandSender sender, String[] args) {
        if (args.length == 2) return CommandBase.getListOfStringsMatchingLastWord(args, SUBS.toArray(new String[0]));
        return new ArrayList<>();
    }

    @Override
    public void runCommand(MinecraftServer server, CommandBase command, ICommandSender sender, String[] args) {
        String sub = args[1].toLowerCase();
        if (sub.equals("status")) {
            RemoteQuestManager.sendStatus(sender);
        } else if (sub.equals("pull")) {
            RemoteQuestManager.pull(sender);
        } else if (sub.equals("push")) {
            String msg = args.length >= 3 ? String.join(" ", Arrays.copyOfRange(args, 2, args.length)) : "update";
            RemoteQuestManager.push(sender, msg, null);
        } else if (sub.equals("pair")) {
            String name = args.length >= 4 ? String.join(" ", Arrays.copyOfRange(args, 3, args.length))
                : "IQQuesting Dev";
            RemoteQuestManager.pair(sender, args[2], name);
        } else if (sub.equals("login")) {
            RemoteQuestManager.login(sender, args[2]);
        } else if (sub.equals("check")) {
            RemoteQuestManager.check(sender);
        } else if (sub.equals("apply")) {
            RemoteQuestManager.apply(sender);
        } else if (sub.equals("rollback")) {
            RemoteQuestManager.rollback(sender);
        }
    }
}
