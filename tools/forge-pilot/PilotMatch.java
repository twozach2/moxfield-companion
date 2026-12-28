package companion.forgepilot;

import com.google.gson.Gson;
import forge.GuiDesktop;
import forge.StaticData;
import forge.ai.LobbyPlayerAi;
import forge.ai.PlayerControllerAi;
import forge.deck.Deck;
import forge.deck.DeckSection;
import forge.deck.io.DeckSerializer;
import forge.game.GameRules;
import forge.game.GameType;
import forge.game.Match;
import forge.game.player.RegisteredPlayer;
import forge.gui.GuiBase;
import forge.model.FModel;

import java.io.File;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/** Experimental launcher for one normal shuffled Commander game, not a Gauntlet writer. */
public final class PilotMatch {
    private static final int POD_SIZE = 4;
    // Commander-banned and checked against all four supplied deck lists, never a hidden zone.
    private static final String ABSENT_NAME = "Black Lotus";
    private static final ManaLoopRecipe.FileRecipes NO_RECIPES =
            new ManaLoopRecipe.FileRecipes(List.of(), List.of(), List.of(), List.of(), List.of(), false);

    public static void main(String[] args) {
        try {
            if (args.length > 1 && args[0].equals("--check-decks")) {
                initialize();
                for (int index = 1; index < args.length; index++) {
                    loadDeck(args[index], index - 1);
                }
                System.out.println("PILOT_DECKS_CHECKED " + (args.length - 1));
            } else if (args.length > 2 && args[0].equals("--check-recipes")) {
                var supplied = ManaLoopRecipe.loadFile(Path.of(args[1]));
                initialize();
                var coverage = new ArrayList<RecipeCoverage>();
                for (int index = 2; index < args.length; index++) {
                    var deck = loadDeck(args[index], index - 2);
                    coverage.add(recipeCoverage(index - 1, deck.getMain().toNameLookup().keySet(),
                            deck.get(DeckSection.Commander).toNameLookup().keySet(), supplied));
                }
                System.out.println("PILOT_RECIPE_COVERAGE " + new Gson().toJson(coverage));
            } else {
                play(args);
            }
        } catch (Exception | AssertionError failure) {
            failure.printStackTrace(System.err);
            System.exit(1);
        }
        System.exit(0);
    }

    private static void play(String[] args) throws java.io.IOException {
        if ((args.length != 6 && args.length != 7) || !(args[0].equals("stock") || args[0].equals("custom"))) {
            throw new IllegalArgumentException("expected stock|custom FOCAL_SEAT DECK1 DECK2 DECK3 DECK4 [RECIPE_TSV]");
        }
        boolean custom = args[0].equals("custom");
        if (!custom && args.length == 7) throw new IllegalArgumentException("mana recipes require the custom arm");
        int focal = Integer.parseInt(args[1]) - 1;
        if (focal < 0 || focal >= POD_SIZE) throw new IllegalArgumentException("focal seat must be 1–4");

        initialize();
        var decks = new ArrayList<Deck>();
        for (int seat = 0; seat < POD_SIZE; seat++) decks.add(loadDeck(args[seat + 2], seat));
        var names = decks.get(focal).getMain().toNameLookup().keySet();
        var commanders = decks.get(focal).get(DeckSection.Commander).toNameLookup().keySet();
        var selection = selectPlans(names, commanders, args.length == 7 ? ManaLoopRecipe.loadFile(Path.of(args[6])) : NO_RECIPES);
        var plans = selection.plans();
        var recipes = selection.mana();
        if (args.length == 7 && !selection.hasRecipeMatch()) {
            throw new IllegalArgumentException("no supplied recipe matches the focal mainboard");
        }
        if (custom && plans.isEmpty() && recipes.isEmpty()) {
            throw new IllegalArgumentException("no combo plan matches the focal mainboard");
        }
        if (custom && plans.stream().anyMatch(plan -> plan.plan().equals(OracleConsultationPilot.PLAN))) {
            validateConsultationName(decks);
        }
        var gson = new Gson();
        var progress = new PilotProgress(gson);
        var trace = new ArrayList<ComboPilot.Decision>();
        var players = new ArrayList<RegisteredPlayer>();
        for (int seat = 0; seat < POD_SIZE; seat++) {
            String name = "Seat " + (seat + 1);
            var lobby = custom && seat == focal
                    ? ComboPilot.focalSeat(name, plans, recipes, decision -> {
                        trace.add(decision);
                        progress.onDecision(decision);
                    }, progress, selection.stockFirst())
                    : new LobbyPlayerAi(name, Set.of());
            lobby.setAiProfile("Default");
            players.add(RegisteredPlayer.forCommander(decks.get(seat)).setPlayer(lobby));
        }

        var rules = new GameRules(GameType.Commander);
        rules.setAppliedVariants(Set.of(GameType.Commander));
        rules.setGamesPerMatch(1);
        var match = new Match(rules, players, "Pilot smoke");
        var game = match.createGame();
        game.setNoGUIUser();
        game.AI_FLAT_MONTE_CARLO = false;
        game.AI_FLAT_MONTE_CARLO_MAX = false;
        for (int seat = 0; seat < POD_SIZE; seat++) {
            Class<?> expected = custom && seat == focal ? ComboPilot.class : PlayerControllerAi.class;
            if (game.getRegisteredPlayers().get(seat).getController().getClass() != expected) {
                throw new IllegalStateException("unexpected controller at seat " + (seat + 1));
            }
        }

        // Use normal Forge opening hands, mulligans, play, and outcome. The
        // caller owns the watchdog; no synthetic winner or draw on timeout.
        var focalController = game.getRegisteredPlayers().get(focal).getController();
        progress.play(game, () -> match.startGame(game));
        var outcome = game.getOutcome();
        if (!game.isGameOver() || outcome == null) throw new IllegalStateException("no terminal outcome");
        String result = outcome.isDraw() ? "draw" : outcome.isWinner(players.get(focal)) ? "win" : "loss";
        int winnerSeat = outcome.isDraw() ? 0 : players.indexOf(outcome.getWinningPlayer()) + 1;
        if (!outcome.isDraw() && winnerSeat == 0) throw new IllegalStateException("winner is not a registered seat");
        boolean oracleWin = result.equals("win") && OracleConsultationPilot.ORACLE.equals(outcome.getWinSpellEffect());
        if (focalController instanceof ComboPilot pilot) pilot.reportGameEnd();
        var summary = new Result(focal + 1, args[0], custom ? selection.policy() : "forge-default",
                result, winnerSeat, outcome.getLastTurnNumber(), oracleWin,
                custom ? selection.planIds() : List.of(), List.copyOf(trace), progress.setupChecks(), progress.engineExits(),
                progress.recastRejections());
        System.out.println("PILOT_RESULT " + gson.toJson(summary));
    }

    record RecipeCoverage(int deckIndex, List<String> builtInPlans, List<String> matchingRecipes,
                          boolean eligibleWithFile, List<String> plans, String policy) {}

    static RecipeCoverage recipeCoverage(int deckIndex, Set<String> main, Set<String> commanders,
                                         ManaLoopRecipe.FileRecipes supplied) {
        var selection = selectPlans(main, commanders, supplied);
        var ids = selection.planIds();
        var builtIns = ids.subList(0, selection.builtInCount());
        return new RecipeCoverage(deckIndex, builtIns, ids.subList(builtIns.size(), ids.size()),
                selection.hasRecipeMatch(), ids, selection.hasRecipeMatch() ? selection.policy() : null);
    }

    private record PlanSelection(int builtInCount, List<ComboPilot.Registration> plans, List<ManaLoopRecipe> mana,
                                 List<TopRecastLine.Recipe> top, List<PersistMillLine.Recipe> persist,
                                 List<SacDrainLine.Recipe> sacDrain, List<NativePayoffLine.Recipe> nativePayoffs,
                                 boolean stockFirst, boolean standaloneRecast) {
        boolean hasRecipeMatch() {
            return !mana.isEmpty() || !top.isEmpty() || !persist.isEmpty() || !sacDrain.isEmpty() || !nativePayoffs.isEmpty();
        }

        List<String> planIds() {
            var ids = new ArrayList<String>();
            plans.forEach(p -> ids.add(p.plan().id()));
            mana.forEach(r -> ids.add(r.id()));
            return List.copyOf(ids);
        }

        String policy() {
            if (stockFirst) {
                if (persist.stream().anyMatch(PersistMillLine.Recipe::damage)) {
                    if (Boolean.getBoolean(BlockerBeforeRemoval.PROPERTY)) return BlockerBeforeRemoval.VERSION;
                    return Boolean.getBoolean(ReturnSwing.PROPERTY) ? ReturnSwing.VERSION : ComboPilot.STOCK_FIRST_PERSIST_NATIVE_VERSION;
                }
                if (standaloneRecast) return ComboPilot.STOCK_FIRST_RECAST_DEVELOPMENT_VERSION;
                if (top.stream().anyMatch(TopRecastLine.Recipe::supportsStockFirstTutor)) return ComboPilot.STOCK_FIRST_RECAST_FINISH_VERSION;
                if (!mana.isEmpty()) return ComboPilot.STOCK_FIRST_MANA_VERSION;
                return ComboPilot.STOCK_FIRST_FINISH_VERSION;
            }
            if (!mana.isEmpty() || !top.isEmpty() || !persist.isEmpty()) return ComboCoordinator.VERSION;
            if (!nativePayoffs.isEmpty()) return NativePayoffLine.VERSION;
            if (!sacDrain.isEmpty()) return SacDrainLine.VERSION;
            return ComboPilot.VERSION;
        }
    }

    private static PlanSelection selectPlans(Set<String> main, Set<String> commanders,
                                             ManaLoopRecipe.FileRecipes supplied) {
        var plans = new ArrayList<>(ComboPilot.plansFor(main, ABSENT_NAME));
        int builtInCount = plans.size();
        var mana = supplied.mana().stream().filter(recipe -> recipe.matchesDeck(main, commanders)).toList();
        var top = supplied.top().stream().filter(recipe -> recipe.plan().isInDeck(main)).toList();
        var persist = supplied.persist().stream().filter(recipe -> main.contains(recipe.creature())
                && main.contains(recipe.outlet()) && (main.contains(recipe.support()) || commanders.contains(recipe.support())))
                .toList();
        var sacDrain = supplied.sacDrain().stream().filter(recipe -> recipe.plan().isInDeck(main)).toList();
        var nativePayoffs = supplied.nativePayoffs().stream().filter(recipe -> recipe.matchesDeck(main, commanders)).toList();
        for (var recipe : top) {
            plans.add(new ComboPilot.Registration(recipe.plan(), () -> new TopRecastLine(recipe)));
        }
        for (var recipe : persist) {
            plans.add(new ComboPilot.Registration(recipe.plan(), () -> new PersistMillLine(recipe)));
        }
        for (var recipe : sacDrain) {
            plans.add(new ComboPilot.Registration(recipe.plan(), () -> new SacDrainLine(recipe)));
        }
        for (var recipe : nativePayoffs) {
            plans.add(new ComboPilot.Registration(recipe.plan(), recipe::create));
        }
        boolean standaloneRecast = plans.size() == top.size() && mana.isEmpty()
                && !top.isEmpty() && top.stream().allMatch(TopRecastLine.Recipe::supportsStockFirstTutor);
        boolean stockFirst = supplied.stockFirst() || standaloneRecast;
        if (stockFirst) {
            boolean oracle = plans.stream().anyMatch(plan -> plan.plan().equals(OracleConsultationPilot.PLAN));
            if (builtInCount != (oracle ? 1 : 0) || !sacDrain.isEmpty() || !nativePayoffs.isEmpty()
                    || (mana.isEmpty() && top.stream().noneMatch(recipe -> recipe.payoff() != null)
                        && persist.stream().noneMatch(PersistMillLine.Recipe::damage))) {
                throw new IllegalArgumentException("stock-first requires a matching mana, recast, or persist damage recipe and supports only the Oracle built-in");
            }
        }
        var selection = new PlanSelection(builtInCount, List.copyOf(plans), mana, top, persist, sacDrain, nativePayoffs,
                stockFirst, standaloneRecast);
        var ids = selection.planIds();
        if (new java.util.HashSet<>(ids).size() != ids.size()) {
            throw new IllegalArgumentException("a supplied recipe ID conflicts with a reviewed plan");
        }
        return selection;
    }

    private record Result(int focalSeat, String arm, String policy, String outcome, int winnerSeat, int turns,
                          boolean oracleWin, List<String> plans, List<ComboPilot.Decision> decisions,
                          List<PilotProgress.SetupCheck> setup, List<PilotProgress.EngineExit> engineExits,
                          List<PilotProgress.RecastRejection> recastRejections) {}

    private static void initialize() {
        GuiBase.setInterface(new GuiDesktop());
        FModel.initialize(null, null);
    }

    private static Deck loadDeck(String file, int seat) {
        Deck deck = DeckSerializer.fromFile(new File(file));
        var commanders = deck == null ? null : deck.get(DeckSection.Commander);
        int commanderCount = commanders == null ? 0 : commanders.countAll();
        if (commanderCount < 1 || commanderCount > 2 || commanderCount + deck.getMain().countAll() != 100) {
            throw new IllegalArgumentException("seat " + (seat + 1) + " did not load as a full 100-card deck");
        }
        for (var section : deck) {
            for (var entry : section.getValue()) {
                var card = entry.getKey();
                if (card.getRules().isUnsupported()) {
                    throw new IllegalArgumentException("unsupported card at seat " + (seat + 1));
                }
            }
        }
        return deck;
    }

    private static void validateConsultationName(List<Deck> decks) {
        if (StaticData.instance().getCommonCards().getFaceByName(ABSENT_NAME) == null) {
            throw new IllegalStateException("the Consultation name is missing from the Forge database");
        }
        for (Deck deck : decks) {
            for (var section : deck) {
                for (var entry : section.getValue()) {
                    if (entry.getKey().getAllFaces().stream()
                            .anyMatch(face -> face.getName().equalsIgnoreCase(ABSENT_NAME))) {
                        throw new IllegalArgumentException("the Consultation name is in a submitted deck");
                    }
                }
            }
        }
    }
}
