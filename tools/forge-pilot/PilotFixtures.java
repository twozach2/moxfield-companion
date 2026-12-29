package companion.forgepilot;

import com.google.gson.Gson;
import forge.GuiDesktop;
import forge.StaticData;
import forge.ai.ComputerUtil;
import forge.ai.LobbyPlayerAi;
import forge.ai.PlayerControllerAi;
import forge.card.mana.ManaCost;
import forge.deck.Deck;
import forge.game.Game;
import forge.game.GameRules;
import forge.game.GameStage;
import forge.game.GameState;
import forge.game.GameType;
import forge.game.Match;
import forge.game.ability.ApiType;
import forge.game.combat.Combat;
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.player.RegisteredPlayer;
import forge.game.zone.ZoneType;
import forge.gui.GuiBase;
import forge.model.FModel;
import forge.util.MyRandom;
import forge.util.ThreadUtil;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

import static companion.forgepilot.ComboPilot.Kind.NAME_CARD;
import static companion.forgepilot.ComboPilot.Kind.OFFER_ACTION;
import static companion.forgepilot.ComboPilot.Kind.OFFER_TUTOR;
import static companion.forgepilot.ComboPilot.Kind.PLAN_NATIVE_SEARCH_TARGET;
import static companion.forgepilot.ComboPilot.Kind.SELECT_TUTOR_TARGET;
import static companion.forgepilot.OracleConsultationPilot.CONSULTATION;
import static companion.forgepilot.OracleConsultationPilot.ORACLE;
import static companion.forgepilot.PainterGrindstoneLine.PAINTER;
import static companion.forgepilot.PainterGrindstoneLine.GRINDSTONE;

/** Fixed Commander positions run with the pinned engine's regular priority loop. */
public final class PilotFixtures {
    private static final int POD_SIZE = 4;
    /** Fixed harness RNG seed: reproducible fixtures, unchanged assertions. */
    private static final long FIXTURE_RANDOM_SEED = 20261227L;
    private static final ComboPlan ORACLE_PLAN = OracleConsultationPilot.PLAN;
    private static final ComboPlan PAINTER_PLAN = PainterGrindstoneLine.PLAN;
    private static final List<ComboPilot.Decision> ORACLE_WIN = List.of(
            decision(ORACLE_PLAN, OFFER_ACTION, ORACLE),
            decision(ORACLE_PLAN, OFFER_ACTION, CONSULTATION),
            decision(ORACLE_PLAN, NAME_CARD, "Black Lotus"));

    public static void main(String[] args) {
        try {
            String group = args.length == 2 ? args[1] : "all";
            if (args.length != 1 && !(args.length == 2 && Set.of("stock-first", "recast").contains(group))) {
                throw new IllegalArgumentException("expected fixture directory [stock-first|recast]");
            }
            GuiBase.setInterface(new GuiDesktop());
            FModel.initialize(null, null);
            Path fixtures = Path.of(args[0]);
            var done = new CompletableFuture<Void>();
            // Schedule on Forge's own game thread. No random decks, draws, or mulligans.
            ThreadUtil.invokeInGameThread(() -> {
                try {
                    switch (group) {
                        case "stock-first" -> runStockFirstCases(fixtures);
                        case "recast" -> runRecastGroup(fixtures);
                        default -> runAll(fixtures);
                    }
                    done.complete(null);
                } catch (Exception | AssertionError failure) {
                    done.completeExceptionally(failure);
                }
            });
            done.get(45, TimeUnit.SECONDS);
        } catch (Exception | AssertionError failure) {
            Throwable reported = failure;
            if (failure instanceof ExecutionException wrapped && wrapped.getCause() != null) {
                // done.get wraps the game-thread outcome; classify by the cause.
                reported = wrapped.getCause();
            }
            if (reported instanceof AssertionError) {
                // Explicit assertion-abort evidence: the runner labels a
                // fixture failed only when this marker is on the captured
                // stderr, so a JVM/startup exit 1 that never reached this
                // handler (unresolvable main class, unrecognized option,
                // pre-main linkage failure, VM crash) can never masquerade
                // as a pilot assertion failure.
                System.err.println("PILOT_ASSERTION_ABORT " + reported.getClass().getName()
                        + (reported.getMessage() == null ? "" : ": " + reported.getMessage()));
            } else {
                // Initialization/resource-I/O/internal-deadline aborts are
                // infrastructure, never pilot assertion failures: the runner
                // maps exit 3 to blocked and keeps unexecuted fixtures
                // unverified. AssertionError (require()) stays exit 1.
                System.err.println("PILOT_INFRASTRUCTURE_ABORT " + reported.getClass().getName()
                        + (reported.getMessage() == null ? "" : ": " + reported.getMessage()));
            }
            reported.printStackTrace(System.err);
            System.exit(reported instanceof AssertionError ? 1 : 3);
        }
        System.exit(0);
    }

    private static void runAll(Path fixtures) throws Exception {
        for (int seat = 0; seat < POD_SIZE; seat++) {
            Position result = run(fixtures, "oracle-consultation", seat, true);
            require(result.decisions.equals(ORACLE_WIN),
                    "expected both casts and one name decision: " + result.decisions);
            require(result.oracleWin, "Forge did not credit the focal pilot with an Oracle win");
            require(result.librarySize == 0 && result.exiledCards == 8,
                    "Consultation did not exile the fixture's eight library cards");
            System.out.printf("PASS oracle-consultation (focal seat %d)%n", seat + 1);
        }

        for (String scenario : List.of("missing-piece", "missing-black-mana", "wrong-phase")) {
            Position result = run(fixtures, scenario, 0, true);
            require(result.decisions.isEmpty() && !result.oracleWin,
                    scenario + " incorrectly took the combo line: " + result);
            System.out.println("PASS " + scenario);
        }

        for (String scenario : List.of("spell-limit", "trigger-suppressed")) {
            Position result = run(fixtures, scenario, 0, true);
            require(result.decisions.equals(List.of(decision(ORACLE_PLAN, OFFER_ACTION, ORACLE))) && !result.oracleWin
                            && result.librarySize == 8 && result.exiledCards == 0,
                    scenario + " must prevent Consultation without exiling the library: " + result);
            System.out.println("PASS " + scenario);
        }

        Position fallback = run(fixtures, "stock-fallback", 0, true);
        require(fallback.decisions.isEmpty() && fallback.battlefield.contains("Forest"),
                "the custom controller must delegate an ordinary land drop to stock AI: " + fallback);
        System.out.println("PASS stock fallback");

        Position stock = run(fixtures, "oracle-consultation", 0, false);
        require(stock.decisions.isEmpty(), "stock control unexpectedly used the hook");
        System.out.println("PASS stock control (Oracle win: " + stock.oracleWin + ")");

        runTutorCases(fixtures);
        runPainterCases(fixtures);
        runManaCases(fixtures);
        runAssemblyCases(fixtures);
        runEngineFirstCases(fixtures);
        runManaTutorCases(fixtures);
        runManaSeedCases(fixtures);
        runManaRetentionCases(fixtures);
        runPieceRetentionCases(fixtures);
        runManaRecoveryCases(fixtures);
        runRecastCases(fixtures);
        runLifeRecastCases(fixtures);
        runLifeRecastTutorCases(fixtures);
        runLifeRecastRetentionCases(fixtures);
        runLifeRecastCleanupCases(fixtures);
        runRecastTopSearchCases(fixtures);
        runPersistCases(fixtures);
        runDrawAccessCases(fixtures);
        runSharedAssemblyAccessCases(fixtures);
        runPreDrawTutorCases(fixtures);
        runNativeSearchCases(fixtures);
        runCoordinatorCases(fixtures);
        runPartialAssemblyCases(fixtures);
        runNativeContinuationCases(fixtures);
        runPayoffRecoveryCases(fixtures);
        runSameTurnConversionCases(fixtures);
        runSacDrainCases(fixtures);
        runNativePayoffCases(fixtures);
        runRecipeCoverageCases(fixtures);
        runStockFirstCases(fixtures);
    }

    private static void runRecastGroup(Path fixtures) throws Exception {
        runStockFirstRecastCases(fixtures);
        runRecastCases(fixtures);
        runLifeRecastCases(fixtures);
        runLifeRecastTutorCases(fixtures);
        runLifeRecastRetentionCases(fixtures);
        runLifeRecastCleanupCases(fixtures);
        runRecastTopSearchCases(fixtures);
        runNativeSearchCases(fixtures);
        runManaRecoveryCases(fixtures);
        runPayoffRecoveryCases(fixtures);
        runStockFirstManaCases(fixtures);
    }

    private static void runStockFirstCases(Path fixtures) throws Exception {
        runReturnSwingCases(fixtures);
        runBlockerBeforeRemovalCases(fixtures);
        String earlyCase = "persist-draw-early";
        var early = run(fixtures, earlyCase, 0, true, true, Map.of());
        var stock = run(fixtures, earlyCase, 0, false);
        var v45 = run(fixtures, earlyCase, 0, true);
        require(early.decisions.isEmpty() && early.battlefield.equals(stock.battlefield)
                        && early.hand.equals(stock.hand) && early.library.get(0).equals(stock.library.get(0))
                        && count(v45, ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET) == 1,
                "stock-first must leave the tutor alone where v45 directs it to the Ring: " + early);

        var angelsInHand = Map.of("phase", "MAIN2", "hand", "Serra Angel;Enlightened Tutor",
                "battlefield", "Plains;Plains;Plains;Plains;Plains");
        var angels = run(fixtures, earlyCase, 0, true, true, angelsInHand);
        require(angels.decisions.isEmpty() && angels.battlefield.contains("Serra Angel"),
                "Angel development must not be displaced by combo setup: " + angels);
        var combat = Map.of("throughTurn", "4", "stepLimit", "250", "hand", "",
                "battlefield", "Giada, Font of Hope;Serra Angel");
        var attackers = run(fixtures, earlyCase, 0, true, true, combat);
        require(attackers.decisions.isEmpty() && attackers.opponentLives.stream().mapToInt(Integer::intValue).sum() == 114,
                "Giada and the other Angel must attack when the combo isn't in reach: " + attackers);
        System.out.println("PASS stock-first Giada leaves speculative setup, development, and attacks to stock");

        String assembled = "native-persist-damage-disrupted";
        var ready = run(fixtures, assembled, 0, true, true, Map.of("removeDuringPersist", ""));
        require(ready.focalWin && count(ready, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6,
                "the assembled damage line must actually win the table: " + ready);
        var onePiece = Map.of("removeDuringPersist", "", "hand", "Twilight Shepherd",
                "battlefield", "Giada, Font of Hope;Blasting Station;Plains;Plains;Plains;Plains;Plains;Plains");
        var oneCast = run(fixtures, assembled, 0, true, true, onePiece);
        require(oneCast.focalWin && count(oneCast, ComboPilot.Kind.PERSIST_DEPLOY) == 1,
                "take a funded single cast into a table win: " + oneCast);
        var locked = new java.util.HashMap<>(onePiece);
        locked.put("opponentBattlefield", "Stony Silence");
        var unusable = run(fixtures, assembled, 0, true, true, locked);
        require(count(unusable, ComboPilot.Kind.PERSIST_DEPLOY) == 0 && !unusable.focalWin,
                "don't override deployment if the outlet's activation is prohibited: " + unusable);
        var blocked = run(fixtures, assembled, 0, true, true, Map.of("removeDuringPersist", "",
                "opponentBattlefield", "Leyline of Sanctity"));
        require(count(blocked, ComboPilot.Kind.PERSIST_SACRIFICE) == 0 && !blocked.focalWin,
                "don't start shooting when one opponent can't be targeted: " + blocked);
        var broken = run(fixtures, assembled, 0, true, true, Map.of("hand", "Plains", "landsPlayed", "0"));
        require(count(broken, ComboPilot.Kind.PERSIST_SACRIFICE) == 1 && count(broken, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 0
                        && broken.battlefield.contains("Plains") && !broken.focalWin,
                "after losing support, verify the interrupted cycle and return to stock: " + broken);
        System.out.println("PASS stock-first Giada executes, checks table lethality, and stops on disruption");

        var commanderFinish = Map.of("phase", "MAIN2", "removeDuringPersist", "",
                "command", "Giada, Font of Hope|IsCommander", "previousCommanderCast", "true",
                "commanderRoundTrip", "true", "hand", "Blasting Station;Serra Angel",
                "battlefield", "Twilight Shepherd;Plains;Plains;Plains;Plains;Plains;Plains;Plains");
        var twoCast = run(fixtures, assembled, 0, true, true, commanderFinish);
        require(twoCast.focalWin && count(twoCast, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6
                        && twoCast.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.PERSIST_DEPLOY)
                        .map(ComboPilot.Decision::card).toList().equals(List.of("Giada, Font of Hope", "Blasting Station")),
                "re-cast the taxed commander before spending on the outlet and finish: " + twoCast);
        var shortMana = new java.util.HashMap<>(commanderFinish);
        shortMana.put("battlefield", "Twilight Shepherd;Plains;Plains;Plains;Plains;Plains;Plains");
        var unfunded = run(fixtures, assembled, 0, true, true, shortMana);
        var normal = run(fixtures, assembled, 0, false, false, shortMana);
        require(count(unfunded, ComboPilot.Kind.PERSIST_DEPLOY) == 0 && !unfunded.focalWin
                        && unfunded.battlefield.equals(normal.battlefield) && unfunded.battlefield.contains("Serra Angel"),
                "two individually payable spells may still compete for mana; leave the Angel play to stock: " + unfunded);
        var shutOff = new java.util.HashMap<>(commanderFinish);
        shutOff.put("opponentBattlefield", "Stony Silence");
        var noFinish = run(fixtures, assembled, 0, true, true, shutOff);
        require(count(noFinish, ComboPilot.Kind.PERSIST_DEPLOY) == 0 && !noFinish.focalWin,
                "do not re-cast the commander for a disabled outlet: " + noFinish);
        System.out.println("PASS stock-first Giada re-casts a taxed commander only for a funded, legal finish");

        String tutorCase = "persist-draw-complete-first";
        var unpayable = run(fixtures, tutorCase, 0, true, true, Map.of("phase", "UPKEEP", "opponentLife", "2"));
        require(count(unpayable, OFFER_TUTOR) == 0 && count(unpayable, SELECT_TUTOR_TARGET) == 0,
                "don't redirect a tutor without mana left to deploy the outlet: " + unpayable);
        var funded = Map.of("phase", "UPKEEP", "throughTurn", "4", "stepLimit", "250", "opponentLife", "2",
                "battlefield", "Giada, Font of Hope;Twilight Shepherd;Plains;Plains;Plains;Plains");
        var guided = run(fixtures, tutorCase, 0, true, true, funded);
        var station = new ComboPilot.Decision("413-1681-4140", SELECT_TUTOR_TARGET, "Blasting Station");
        require(guided.decisions.contains(station) && guided.focalWin,
                "follow the exact tutor with the normal draw, real cast, and table win: " + guided);
        var noTarget = new java.util.HashMap<>(funded);
        noTarget.put("library", "The One Ring;Altar of Dementia;Plains;Plains");
        var missing = run(fixtures, tutorCase, 0, true, true, noTarget);
        require(count(missing, OFFER_TUTOR) == 1 && count(missing, SELECT_TUTOR_TARGET) == 0
                        && count(missing, ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET) == 0 && !missing.focalWin,
                "if Forge can't reveal the target, fall back instead of choosing a different combo search: " + missing);
        System.out.println("PASS stock-first Giada only guides a funded, exact pre-draw tutor");
        var fair = Map.of("phase", "MAIN2", "openingSearch", "Inventors' Fair", "removeDuringPersist", "",
                "battlefield", "Giada, Font of Hope;Twilight Shepherd;Inventors' Fair;Plains;Plains;Plains;Plains;Plains;Plains;Plains;Ornithopter;Darksteel Relic;Soul-Guide Lantern",
                "library", "Angel of the Ruins;Blasting Station;Plains;Plains;Plains");
        var fromFair = run(fixtures, assembled, 0, true, true, fair);
        var nativeStation = new ComboPilot.Decision("413-1681-4140", PLAN_NATIVE_SEARCH_TARGET, "Blasting Station");
        require(fromFair.focalWin && fromFair.decisions.contains(nativeStation)
                        && count(fromFair, OFFER_TUTOR) == 0 && count(fromFair, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6,
                "redirect a paid native search into the available finish, without offering another action: " + fromFair);
        for (String blocker : List.of("Stony Silence", "Leyline of Sanctity")) {
            var disrupted = new java.util.HashMap<>(fair);
            disrupted.put("opponentBattlefield", blocker);
            var withPilot = run(fixtures, assembled, 0, true, true, disrupted);
            require(!withPilot.decisions.contains(nativeStation) && withPilot.hand.contains("Angel of the Ruins")
                            && withPilot.library.contains("Blasting Station") && !withPilot.focalWin,
                    "keep Forge's target when an opponent or the outlet is protected: " + withPilot);
        }
        var shortCommand = new java.util.HashMap<>(fair);
        shortCommand.put("battlefield", fair.get("battlefield").substring("Giada, Font of Hope;".length()));
        shortCommand.put("command", "Giada, Font of Hope|IsCommander");
        shortCommand.put("previousCommanderCast", "true");
        var unaffordableSupport = run(fixtures, assembled, 0, true, true, shortCommand);
        require(unaffordableSupport.hand.contains("Angel of the Ruins") && unaffordableSupport.library.contains("Blasting Station"),
                "keep the Angel target when the paid search leaves too little mana for the taxed commander: " + unaffordableSupport);
        System.out.println("PASS stock-first Giada guides a paid Inventors' Fair search only toward an available finish");
        runStockFirstRecastCases(fixtures);
        runStockFirstManaCases(fixtures);
    }

    private static void runReturnSwingCases(Path fixtures) throws Exception {
        String scenario = "persist-draw-early";
        var board = new java.util.HashMap<>(Map.of("phase", "COMBAT_DECLARE_ATTACKERS", "hand", "",
                "focalLife", "4", "otherOpponentsLife", "5", "probeAttack", "2",
                "battlefield", "Angel of Serenity;Angel of Finality;Righteous Valkyrie",
                "opponentBattlefield", "Hill Giant;Runeclaw Bear"));
        board.put("expectedHoldbacks", "Angel of Serenity");
        run(fixtures, scenario, 0, true, true, board);
        board.put("expectedHoldbacks", "");
        board.put("focalLife", "6");
        run(fixtures, scenario, 0, true, true, board);
        board.put("focalLife", "4");
        board.put("otherOpponentsLife", "10");
        run(fixtures, scenario, 0, true, true, board);

        var tax = Map.of("phase", "COMBAT_DECLARE_ATTACKERS", "hand", "", "focalLife", "5", "probeAttack", "2",
                "battlefield", "Archangel of Tithes", "opponentBattlefield", "Stampeding Rhino;Stampeding Rhino",
                "expectedHoldbacks", "Archangel of Tithes");
        run(fixtures, scenario, 0, true, true, tax);
        var forced = Map.of("phase", "COMBAT_DECLARE_ATTACKERS", "hand", "", "focalLife", "2", "probeAttack", "2",
                "battlefield", "Goblin Assault;Goblin Piledriver", "opponentBattlefield", "Runeclaw Bear",
                "expectedHoldbacks", "");
        run(fixtures, scenario, 0, true, true, forced);
        System.out.println("PASS return swing holds back for visible lethality, preserves kills and forced attacks, and values an untapped tax");
    }

    private static void runBlockerBeforeRemovalCases(Path fixtures) throws Exception {
        String scenario = "persist-draw-early";
        var board = Map.of("phase", "MAIN1", "focalLife", "4", "hand", "Get Lost;Lyra Dawnbringer",
                "battlefield", "Plains;Plains;Plains;Plains;Plains",
                "opponentBattlefield", "Eidolon of Rhetoric;Krenko, Mob Boss",
                "allOpponentsBattlefield", "Hill Giant");
        var property = BlockerBeforeRemoval.PROPERTY;
        var original = System.clearProperty(property);
        try {
            var stock = run(fixtures, scenario, 0, true, true, board);
            require(stock.graveyard.contains("Get Lost") && stock.hand.contains("Lyra Dawnbringer"),
                    "stock should spend its only spell on removal: " + stock);
            System.setProperty(property, "true");
            var defended = run(fixtures, scenario, 0, true, true, board);
            require(defended.battlefield.contains("Lyra Dawnbringer") && defended.hand.contains("Get Lost"),
                    "a payable blocker covering multiple swings must resolve before removal: " + defended);

            var controls = List.of(
                    Map.of("opponentBattlefield", "Krenko, Mob Boss"),
                    Map.of("focalLife", "10"),
                    Map.of("allOpponentsBattlefield", ""),
                    Map.of("battlefield", "Plains;Plains;Plains;Plains"),
                    Map.of("opponentBattlefield", "Eidolon of Rhetoric;Krenko, Mob Boss;Authority of the Consuls"),
                    Map.of("allOpponentsBattlefield", "Mantis Rider;Mantis Rider"),
                    Map.of("battlefield", board.get("battlefield") + ";Serra Angel"));
            for (var changes : controls) {
                var control = new java.util.HashMap<>(board);
                control.putAll(changes);
                System.clearProperty(property);
                var baseline = run(fixtures, scenario, 0, true, true, control);
                System.setProperty(property, "true");
                var kept = run(fixtures, scenario, 0, true, true, control);
                require(kept.equals(baseline), "blocker check must leave the stock play alone for " + changes + ": " + kept);
            }
        } finally {
            if (original == null) System.clearProperty(property);
            else System.setProperty(property, original);
        }
        System.out.println("PASS blocker-first casts a funded blocker under a spell cap and preserves stock where it cannot improve survival");
    }

    private static void runStockFirstRecastCases(Path fixtures) throws Exception {
        String missing = "recast-free-reservoir-missing";
        var stock = run(fixtures, missing, 0, false);
        var delegated = run(fixtures, missing, 0, true, true, Map.of());
        var drawOnly = run(fixtures, missing, 0, true);
        require(delegated.decisions.isEmpty() && delegated.librarySize == stock.librarySize
                        && count(drawOnly, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) > 0,
                "stock-first must leave a draw-only engine to stock instead of forcing the old loop: " + delegated);
        requireRecastRejection(delegated, PilotProgress.RecastRejectionKind.MISSING_PAYOFF, "Aetherflux Reservoir");
        var taxed = run(fixtures, missing, 0, true, true, Map.of("opponentBattlefield", "Sphere of Resistance"));
        requireRecastRejection(taxed, PilotProgress.RecastRejectionKind.CAST_RESTRICTION, "Sphere of Resistance");
        require(taxed.decisions.isEmpty(), "a restriction observation must not offer a recast: " + taxed);

        String pod = "recast-free-reservoir-pod";
        String engine = "Sensei's Divining Top;Mystic Forge;Etherium Sculptor";
        var visible = Map.of("hand", "Aetherflux Reservoir", "battlefield", engine + ";Island;Island;Island;Island");
        var deployed = run(fixtures, pod, 0, true, true, visible);
        require(deployed.focalWin && count(deployed, ComboPilot.Kind.RECAST_DEPLOY) == 1
                        && count(deployed, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3,
                "one payable Reservoir cast must lead to three resolved eliminations: " + deployed);
        var partial = run(fixtures, pod, 0, true, true, Map.of("hand", "", "library", "Island;Swamp;Forest;Island;Swamp;Forest;Island",
                "battlefield", engine + ";Aetherflux Reservoir"));
        require(partial.decisions.isEmpty() && !partial.focalWin,
                "enough cards for one shot is not a table win: " + partial);
        requireRecastRejection(partial, PilotProgress.RecastRejectionKind.INSUFFICIENT_TABLE_LIFE, "Aetherflux Reservoir");
        var protectedSeat = run(fixtures, pod, 0, true, true, Map.of("opponentBattlefield", "Leyline of Sanctity",
                "hand", "", "battlefield", engine + ";Aetherflux Reservoir"));
        require(protectedSeat.decisions.isEmpty() && !protectedSeat.focalWin,
                "do not start recasting when one opponent can't be shot: " + protectedSeat);
        requireRecastRejection(protectedSeat, PilotProgress.RecastRejectionKind.NO_LETHAL_TABLE_TARGETS, "Aetherflux Reservoir");
        var countered = run(fixtures, pod, 0, true, true, Map.of("hand", "", "battlefield", engine + ";Aetherflux Reservoir",
                "opponentBattlefield", "Chalice of the Void|Counters:CHARGE=1"));
        require(count(countered, ComboPilot.Kind.RECAST_REMOVED_FROM_STACK) == 1
                        && count(countered, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 0 && !countered.focalWin,
                "the recast must stop if Forge counters the first Top cast: " + countered);
        System.out.println("PASS stock-first Vraska delegates draw-only and partial lines, resolves a funded Reservoir finish");
        runStockFirstRecastDevelopmentCases(fixtures, pod);
        runStockFirstRecastSearchCases(fixtures, pod);
        runRecastAccessCases(fixtures, pod);
        runStagedRecastAccessCases(fixtures, pod);
        runRecastPayoffHandoffCases(fixtures, pod);
    }

    private static void runStockFirstRecastDevelopmentCases(Path fixtures, String fixture) throws Exception {
        String top = "Sensei's Divining Top";
        String forge = "Mystic Forge";
        String sculptor = "Etherium Sculptor";
        String mechanaut = "Enthusiastic Mechanaut";
        String payoff = "Aetherflux Reservoir";
        var recasts = ManaLoopRecipe.loadFile(fixtures.resolve("top-recast.tsv"));
        var standalone = PilotMatch.recipeCoverage(1, Set.of(top, forge, sculptor, mechanaut, payoff), Set.of(), recasts);
        require(standalone.plans().contains("fixture:mechanaut") && ComboCoordinator.VERSION.equals(standalone.policy()),
                "a matching draw-only recipe must keep the mixed play style: " + standalone);
        var terminal = PilotMatch.recipeCoverage(1, Set.of(top, forge, sculptor, payoff), Set.of(), recasts);
        require(terminal.plans().equals(List.of("fixture:forge-payoff"))
                        && ComboPilot.STOCK_FIRST_RECAST_DEVELOPMENT_VERSION.equals(terminal.policy()),
                        "a terminal-only recipe augments stock development without a TSV strategy flag: " + terminal);

        String library = "Island;Swamp;Forest;".repeat(7) + "Island";
        String threat = "Colossal Dreadmaw;Ghalta, Primal Hunger";
        var defense = Map.of("hand", "Wrath of God;Fabricate;" + top, "battlefield", "Plains;Plains;Island;Island",
                "library", forge + ";" + library, "opponentBattlefield", threat, "focalLife", "2", "throughTurn", "5", "stepLimit", "700");
        var stock = run(fixtures, fixture, 0, false, false, defense);
        var fallback = run(fixtures, fixture, 0, true, true, defense);
        require(stock.graveyard.contains("Wrath of God") && fallback.graveyard.equals(stock.graveyard)
                        && fallback.focalLife > 0 && fallback.focalLife == stock.focalLife && fallback.decisions.isEmpty(),
                "leave the payable sweeper to stock and survive the attack: " + fallback);

        for (String missing : List.of(top, forge, sculptor)) {
            var installed = List.of(top, forge, sculptor, payoff).stream().filter(name -> !name.equals(missing)).toList();
            String board = String.join(";", installed);
            var finish = run(fixtures, fixture, 0, true, true, Map.of("hand", missing, "library", library,
                    "battlefield", board + ";Island".repeat(4), "stepLimit", "700"));
            requireRecastFinish(finish, ComboPilot.Kind.RECAST_DEPLOY, missing);
            require(finish.decisions.get(0).equals(new ComboPilot.Decision("fixture:forge-payoff", ComboPilot.Kind.RECAST_DEPLOY, missing)),
                    "take over at the last payable cast, without requiring that a tutor found it: " + finish);
        }
        var unfunded = run(fixtures, fixture, 0, true, true, Map.of("hand", forge, "library", library,
                "battlefield", top + ";" + sculptor + ";" + payoff + ";Island;Island"));
        require(unfunded.decisions.isEmpty() && unfunded.hand.contains(forge) && !unfunded.focalWin,
                "don't offer the last piece when its discounted cost still isn't payable: " + unfunded);
        requireRecastRejection(unfunded, PilotProgress.RecastRejectionKind.UNPAYABLE_ACCESS, forge);
        System.out.println("PASS standalone Reservoir lets stock answer threats, then finishes on a payable last piece");

        var tutorForge = run(fixtures, fixture, 0, true, true, Map.of("phase", "MAIN2", "throughTurn", "8", "stepLimit", "700",
                "openingSearch", "Enlightened Tutor", "hand", "Enlightened Tutor", "battlefield", "Plains" + ";Island".repeat(5),
                "library", "Sol Ring;" + payoff + ";" + forge + ";" + library));
        require(tutorForge.decisions.contains(new ComboPilot.Decision("fixture:forge-payoff", PLAN_NATIVE_SEARCH_TARGET, forge))
                        && tutorForge.battlefield.contains(forge) && !tutorForge.battlefield.contains(payoff),
                "a paid early search must put the permission into play without chasing a premature payoff: " + tutorForge);
        var recovery = Map.of("phase", "MAIN2", "hand", "", "library", library,
                "graveyard", "Panharmonicon;Sol Ring;" + forge, "battlefield", "Emry, Lurker of the Loch" + ";Island".repeat(5));
        var recoverForge = run(fixtures, fixture, 0, true, true, recovery);
        require(recoverForge.battlefield.contains(forge) && !recoverForge.graveyard.contains(forge)
                        && recoverForge.decisions.isEmpty(),
                "preserve stock's native recovery and cast of the permission: " + recoverForge);

        var seekPayoff = run(fixtures, fixture, 0, true, true, Map.of("phase", "MAIN2", "stepLimit", "700",
                "openingSearch", "Fabricate", "hand", "Fabricate;" + sculptor,
                "battlefield", forge + ";" + top + ";Island".repeat(9),
                "library", "Sol Ring;" + payoff + ";" + library));
        require(seekPayoff.decisions.contains(new ComboPilot.Decision("fixture:forge-payoff", PLAN_NATIVE_SEARCH_TARGET, payoff)),
                "a paid search may take the payoff when the last support is already held: " + seekPayoff);
        requireRecastFinish(seekPayoff, ComboPilot.Kind.RECAST_DEPLOY, sculptor);
        var whirSearch = new java.util.HashMap<>(Map.of("phase", "MAIN1", "openingSearch", "Whir of Invention",
                "openingSearchX", "4", "hand", "Whir of Invention", "battlefield", "Island" + ";Island".repeat(6),
                "library", "Sol Ring;" + forge + ";" + payoff + ";" + library));
        var paidWhir = run(fixtures, fixture, 0, true, true, whirSearch);
        require(paidWhir.decisions.contains(new ComboPilot.Decision("fixture:forge-payoff", PLAN_NATIVE_SEARCH_TARGET, forge))
                        && paidWhir.battlefield.contains(forge) && !paidWhir.battlefield.contains(payoff),
                "guide an already-paid X=4 Whir to the permission without choosing the payoff: " + paidWhir);
        whirSearch.put("openingSearchX", "1");
        var shortWhir = run(fixtures, fixture, 0, true, true, whirSearch);
        require(!shortWhir.battlefield.contains(forge) && shortWhir.library.contains(forge)
                        && count(shortWhir, PLAN_NATIVE_SEARCH_TARGET) == 0,
                "don't take a four-mana permission from a paid X=1 search: " + shortWhir);
        System.out.println("PASS recast development guides paid searches for permission before a reachable payoff, respects paid X and native recovery");
    }

    private static void runRecastAccessCases(Path fixtures, String fixture) throws Exception {
        String top = "Sensei's Divining Top";
        String forge = "Mystic Forge";
        String emry = "Emry, Lurker of the Loch";
        String whir = "Whir of Invention";
        String reclamation = "Sevinne's Reclamation";
        String reservoir = ";Aetherflux Reservoir";
        String lands = ";Island;Island;Island";
        String library = "Island;Swamp;Forest;".repeat(7) + "Island";
        for (boolean stockFirst : List.of(false, true)) {
            for (String reducer : List.of("Etherium Sculptor", "Enthusiastic Mechanaut")) {
                var options = new java.util.HashMap<>(Map.of("recastRecipe", reducer.equals("Etherium Sculptor")
                        ? "fixture:forge-payoff" : "fixture:mechanaut-payoff", "stepLimit", "700", "hand", "", "library", library));
                String engine = forge + ";" + reducer + reservoir;
                options.put("battlefield", engine);
                options.put("library", top + ";" + library);
                var visible = run(fixtures, fixture, 0, true, stockFirst, options);
                requireRecastFinish(visible, ComboPilot.Kind.RECAST_DEPLOY, top);

                options.put("library", library);
                options.put("graveyard", forge + ";Sol Ring;Panharmonicon");
                options.put("battlefield", top + ";" + reducer + reservoir + lands + ";" + emry);
                var recovered = run(fixtures, fixture, 0, true, stockFirst, options);
                requireRecastFinish(recovered, ComboPilot.Kind.RECAST_RECOVERY, emry);
                require(!recovered.graveyard.contains(forge) && recovered.graveyard.contains("Panharmonicon"),
                        "Emry must recover the missing Forge, not a decoy: " + recovered);

                options.put("graveyard", top + ";Sol Ring;Panharmonicon");
                options.put("battlefield", engine + ";" + emry);
                requireRecastFinish(run(fixtures, fixture, 0, true, stockFirst, options),
                        ComboPilot.Kind.RECAST_RECOVERY, emry);

                options.put("battlefield", engine + lands + ";Plains");
                options.put("hand", reclamation);
                requireRecastFinish(run(fixtures, fixture, 0, true, stockFirst, options),
                        ComboPilot.Kind.RECAST_RECOVERY, reclamation);

                options.remove("graveyard");
                options.put("battlefield", engine + lands);
                options.put("hand", whir);
                options.put("library", "Island;Esper Sentinel;" + top + ";" + library);
                var searched = run(fixtures, fixture, 0, true, stockFirst, options);
                requireRecastFinish(searched, OFFER_TUTOR, whir);
                require(searched.decisions.stream().anyMatch(d -> d.kind() == PLAN_NATIVE_SEARCH_TARGET && top.equals(d.card())),
                        "Whir must select Top from the legal search choices: " + searched);
            }
        }
        String engine = forge + ";Etherium Sculptor" + reservoir;
        var hidden = run(fixtures, fixture, 0, true, false, Map.of("hand", "", "battlefield", engine.replace(forge, forge + "|Tapped"),
                "library", "Island;" + top + ";" + library));
        require(hidden.decisions.isEmpty() && hidden.library.contains(top), "don't play an unseen Top: " + hidden);

        String recoverBoard = top + ";Etherium Sculptor" + reservoir + ";" + emry;
        for (var entry : Map.of("", recoverBoard + ";Island;Island", "Ground Seal", recoverBoard + lands,
                "Tapped", recoverBoard + "|Tapped" + lands).entrySet()) {
            var blocked = run(fixtures, fixture, 0, true, true, Map.of("hand", "", "library", library,
                    "graveyard", forge, "battlefield", entry.getValue(),
                    "opponentBattlefield", entry.getKey().equals("Ground Seal") ? "Ground Seal" : ""));
            require(!blocked.focalWin && count(blocked, ComboPilot.Kind.RECAST_RECOVERY) == 0 && blocked.graveyard.contains(forge),
                    "don't offer unpayable, untargetable, or tapped Emry recovery: " + blocked);
        }
        var tooExpensive = run(fixtures, fixture, 0, true, true, Map.of("hand", reclamation, "library", library,
                "battlefield", recoverBoard.replace(";" + emry, "") + lands + ";Plains", "graveyard", forge));
        require(count(tooExpensive, ComboPilot.Kind.RECAST_RECOVERY) == 0 && tooExpensive.graveyard.contains(forge),
                "Sevinne cannot return a four-mana Forge: " + tooExpensive);
        var whirCase = new java.util.HashMap<>(Map.of("hand", whir, "battlefield", engine + lands + ";Island",
                "library", "Island;Esper Sentinel;" + top + ";" + library, "stepLimit", "700"));
        whirCase.put("removeDuringTutor", "Etherium Sculptor");
        whirCase.put("removeDuringTutorName", whir);
        var disrupted = run(fixtures, fixture, 0, true, false, whirCase);
        require(count(disrupted, OFFER_TUTOR) == 1 && count(disrupted, PLAN_NATIVE_SEARCH_TARGET) == 0 && !disrupted.focalWin,
                "if a response breaks the engine, leave Whir's choice to Forge: " + disrupted);
        whirCase.remove("removeDuringTutor");
        whirCase.remove("removeDuringTutorName");
        whirCase.put("battlefield", engine + ";Island;Island;Plains;Plains");
        var shortBlue = run(fixtures, fixture, 0, true, false, whirCase);
        require(count(shortBlue, OFFER_TUTOR) == 0 && !shortBlue.focalWin, "Improvise cannot pay Whir's blue pips: " + shortBlue);

        var partial = Map.of("hand", "", "battlefield", forge + ";Etherium Sculptor", "library", top + ";" + library);
        var drawEngine = run(fixtures, fixture, 0, true, false, partial);
        var fair = run(fixtures, fixture, 0, true, true, partial);
        require(count(drawEngine, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) == 3 && !drawEngine.focalWin && fair.decisions.isEmpty(),
                "aggressive assembly may create a draw engine; stock-first needs a funded finish: " + drawEngine + " / " + fair);
        System.out.println("PASS free recast assembles through visible Top, Emry, Sevinne, and Whir with native checks");
    }

    private static void runStagedRecastAccessCases(Path fixtures, String fixture) throws Exception {
        String top = "Sensei's Divining Top";
        String forge = "Mystic Forge";
        String installed = top + ";Aetherflux Reservoir";
        String emry = "Emry, Lurker of the Loch";
        String reclamation = "Sevinne's Reclamation";
        String whir = "Whir of Invention";
        String islands = ";Island".repeat(3);
        String library = "Island;Swamp;Forest;".repeat(7) + "Island";
        record Route(String card, String hand, String board, ComboPilot.Kind kind) {}
        var routes = List.of(
                new Route(emry, forge, installed + islands + ";Mountain;" + emry, ComboPilot.Kind.RECAST_RECOVERY),
                new Route(reclamation, forge + ";" + reclamation, installed + islands + ";Mountain;Plains", ComboPilot.Kind.RECAST_RECOVERY),
                new Route(whir, forge + ";" + whir, installed + islands + ";Plains;Plains;Plains", OFFER_TUTOR));
        for (String reducer : List.of("Etherium Sculptor", "Enthusiastic Mechanaut")) {
            String plan = reducer.equals("Etherium Sculptor") ? "fixture:forge-payoff" : "fixture:mechanaut-payoff";
            for (var route : routes) {
                boolean search = route.kind() == OFFER_TUTOR;
                var options = new java.util.HashMap<>(Map.of("recastRecipe", plan, "stepLimit", "700", "hand", route.hand(),
                        "library", search ? library + ";" + reducer : library, "battlefield", route.board() + ";Island"));
                if (!search) options.put("graveyard", reducer + ";Panharmonicon");
                for (boolean stockFirst : List.of(false, true)) {
                    var funded = run(fixtures, fixture, 0, true, stockFirst, options);
                    requireRecastFinish(funded, route.kind(), route.card());
                    require(funded.decisions.get(0).equals(new ComboPilot.Decision(plan, route.kind(), route.card()))
                                    && funded.decisions.contains(new ComboPilot.Decision(plan, ComboPilot.Kind.RECAST_DEPLOY, forge))
                                    && count(funded, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) > 0,
                            "must access the reducer before spending the mana on Forge: " + funded);
                    require(search ? funded.decisions.contains(new ComboPilot.Decision(plan, PLAN_NATIVE_SEARCH_TARGET, reducer))
                                    : funded.graveyard.contains("Panharmonicon") && !funded.graveyard.contains(reducer),
                            "must acquire the reducer, not a decoy: " + funded);
                }
                options.put("battlefield", route.board());
                var unfunded = run(fixtures, fixture, 0, true, true, options);
                require(count(unfunded, route.kind()) == 0 && !unfunded.focalWin,
                        "stock-first must leave a route that is short by one mana to Forge: " + unfunded);
            }
        }
        var disrupted = run(fixtures, fixture, 0, true, true, Map.of("hand", forge + ";" + whir,
                "battlefield", installed + islands + ";Plains".repeat(4), "library", library + ";Etherium Sculptor",
                "removeDuringTutor", "Aetherflux Reservoir", "removeDuringTutorName", whir));
        require(count(disrupted, OFFER_TUTOR) == 1 && count(disrupted, PLAN_NATIVE_SEARCH_TARGET) == 0
                        && count(disrupted, ComboPilot.Kind.RECAST_DEPLOY) == 0 && !disrupted.focalWin,
                "don't steer the search or cast the queued Forge after the payoff is removed: " + disrupted);
        System.out.println("PASS staged recast funds recovery or Whir before Forge, protects Top, and delegates short or broken finishes");
    }

    private static void runRecastPayoffHandoffCases(Path fixtures, String fixture) throws Exception {
        String payoff = "Aetherflux Reservoir";
        String plan = "fixture:forge-payoff";
        String engine = "Sensei's Divining Top;Mystic Forge;Etherium Sculptor";
        String islands = ";Island".repeat(3);
        String filler = "Island;Swamp;Forest;".repeat(8);
        var deploy = new ComboPilot.Decision(plan, ComboPilot.Kind.RECAST_DEPLOY, payoff);
        record Case(String hand, String library, String mana, String tutor, int cyclesBeforeDeploy) {}
        var cases = List.of(
                new Case("", "Island;" + payoff + ";" + filler + "Island", islands, null, 1),
                new Case("Fabricate", filler + payoff, islands.repeat(2), "Fabricate", 0),
                new Case("", "Fabricate;" + filler + payoff, islands.repeat(2), "Fabricate", 1),
                new Case("Enlightened Tutor", filler + payoff, islands + ";Plains", "Enlightened Tutor", 0));
        for (var c : cases) {
            var result = run(fixtures, fixture, 0, true, false, Map.of("hand", c.hand(), "library", c.library(),
                    "battlefield", engine + c.mana(), "stepLimit", "700"));
            requireRecastFinish(result, ComboPilot.Kind.RECAST_DEPLOY, payoff);
            int castIndex = result.decisions.indexOf(deploy);
            var beforeCast = result.decisions.subList(0, castIndex);
            require(beforeCast.stream().filter(d -> d.kind() == ComboPilot.Kind.RECAST_CYCLE_RESOLVED).count() == c.cyclesBeforeDeploy()
                            && count(result, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) <= LifeRecastPayoff.MAX_DRAWS,
                    "must install a funded payoff ahead of further scouting without resetting the turn budget: " + result);
            if (c.tutor() != null) {
                var tutor = new ComboPilot.Decision(plan, OFFER_TUTOR, c.tutor());
                var target = new ComboPilot.Decision(plan, SELECT_TUTOR_TARGET, payoff);
                require(beforeCast.indexOf(tutor) >= 0 && beforeCast.indexOf(tutor) < beforeCast.indexOf(target)
                                && beforeCast.stream().filter(tutor::equals).count() == 1,
                        "expect one native tutor for the payoff before deployment: " + result);
            }
        }
        var shortMana = run(fixtures, fixture, 0, true, false, Map.of("hand", "Fabricate", "library", filler + payoff,
                "battlefield", engine + ";Island".repeat(5)));
        require(shortMana.decisions.get(0).kind() == ComboPilot.Kind.RECAST_DRAW && !shortMana.decisions.contains(deploy) && !shortMana.focalWin,
                "a tutor that can't also fund Reservoir must not replace the first draw: " + shortMana);
        var shortLibrary = run(fixtures, fixture, 0, true, false, Map.of("hand", "", "library", "Island;" + payoff + ";Island;Island;Island;Island",
                "battlefield", engine + islands));
        require(count(shortLibrary, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) == 3 && !shortLibrary.decisions.contains(deploy)
                        && !shortLibrary.focalWin,
                "seeing Reservoir isn't a funded finish if the draw budget won't reach lethal: " + shortLibrary);
        var disrupted = run(fixtures, fixture, 0, true, false, Map.of("hand", "", "library", "Fabricate;" + filler + payoff,
                "battlefield", engine + islands.repeat(2), "removeDuringTutor", "Etherium Sculptor", "removeDuringTutorName", "Fabricate"));
        require(count(disrupted, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) == 1 && count(disrupted, OFFER_TUTOR) == 1
                        && count(disrupted, SELECT_TUTOR_TARGET) == 0 && !disrupted.decisions.contains(deploy) && !disrupted.focalWin,
                "do not steer or cast the payoff when the engine is removed during the handoff: " + disrupted);
        System.out.println("PASS free recast promotes a funded payoff after scouting or searches before it, and stops on short or broken finishes");
    }

    private static void requireRecastFinish(Position position, ComboPilot.Kind route, String card) {
        require(position.decisions.stream().anyMatch(d -> d.kind() == route && card.equals(d.card()))
                        && position.focalWin && count(position, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3,
                "expected " + card + " to complete the engine and resolve three Reservoir shots: " + position);
    }

    private static void runStockFirstRecastSearchCases(Path fixtures, String fixture) throws Exception {
        var pieces = List.of("Sensei's Divining Top", "Mystic Forge", "Etherium Sculptor", "Aetherflux Reservoir");
        String filler = ";Island;Swamp;Forest".repeat(7);
        for (String piece : pieces) {
            var installed = pieces.stream().filter(name -> !name.equals(piece)).toList();
            boolean beforeDraw = piece.equals("Etherium Sculptor");
            var options = new java.util.HashMap<>(Map.of("hand", beforeDraw ? "Enlightened Tutor" : "Fabricate",
                    "phase", beforeDraw ? "UPKEEP" : "MAIN1", "battlefield", String.join(";", installed)
                            + ";Plains" + ";Island".repeat(6), "library", filler.substring(1) + ";" + piece));
            if (beforeDraw) options.put("throughTurn", "4");
            var result = run(fixtures, fixture, 0, true, true, options);
            require(result.decisions.contains(new ComboPilot.Decision("fixture:forge-payoff", SELECT_TUTOR_TARGET, piece))
                            && count(result, ComboPilot.Kind.RECAST_DEPLOY) == 1
                            && count(result, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3 && result.focalWin,
                    "guide, deploy, and finish after tutoring for the last missing " + piece + ": " + result);
        }

        var endStep = run(fixtures, fixture, 0, true, true, Map.of("hand", "Enlightened Tutor", "phase", "END_OF_TURN",
                "previousSeatActive", "true", "throughTurn", "5", "stepLimit", "700",
                "battlefield", "Sensei's Divining Top;Mystic Forge;Aetherflux Reservoir;Plains;Island;Island",
                "library", filler.substring(1) + ";Etherium Sculptor"));
        requireRecastFinish(endStep, SELECT_TUTOR_TARGET, "Etherium Sculptor");
        require(count(endStep, OFFER_TUTOR) == 1, "carry the previous-end-step search into the natural draw: " + endStep);

        String engine = "Sensei's Divining Top;Etherium Sculptor;Aetherflux Reservoir";
        var exact = Map.of("hand", "Fabricate", "battlefield", engine + ";Island".repeat(6),
                "library", "Mystic Forge" + filler);
        var options = new java.util.HashMap<>(exact);
        options.put("battlefield", engine + ";Island".repeat(5));
        var shortMana = run(fixtures, fixture, 0, true, true, options);
        require(count(shortMana, OFFER_TUTOR) == 0 && !shortMana.focalWin,
                "don't guide a search without both payments: " + shortMana);
        options = new java.util.HashMap<>(exact);
        options.put("library", "Mystic Forge;Island;Swamp;Forest;Island;Swamp;Forest");
        var shortLibrary = run(fixtures, fixture, 0, true, true, options);
        require(count(shortLibrary, OFFER_TUTOR) == 0 && !shortLibrary.focalWin,
                "don't search when the remaining draws won't fund the table: " + shortLibrary);
        options = new java.util.HashMap<>(exact);
        options.put("battlefield", "Sensei's Divining Top;Aetherflux Reservoir" + ";Island".repeat(6));
        var partial = run(fixtures, fixture, 0, true, true, options);
        require(count(partial, OFFER_TUTOR) == 0 && !partial.focalWin,
                "leave a two-piece search to stock: " + partial);
        requireRecastRejection(partial, PilotProgress.RecastRejectionKind.MISSING_ENGINE_PIECE, "Mystic Forge");
        options = new java.util.HashMap<>(exact);
        options.put("removeDuringTutor", "Etherium Sculptor");
        options.put("removeDuringTutorName", "Fabricate");
        var broken = run(fixtures, fixture, 0, true, true, options);
        require(count(broken, OFFER_TUTOR) == 1 && count(broken, SELECT_TUTOR_TARGET) == 0
                        && count(broken, ComboPilot.Kind.RECAST_DEPLOY) == 0 && !broken.focalWin,
                "leave selection to stock if a response breaks the line: " + broken);
        System.out.println("PASS stock-first Vraska converts exact hand and pre-draw searches, leaves partial or disrupted lines to Forge");
    }

    private static void runStockFirstManaCases(Path fixtures) throws Exception {
        var partial = run(fixtures, "coordinator-mana-tutor-chain", 0, true, true, Map.of());
        require(partial.decisions.isEmpty(), "don't steer tutors from a partial mana engine: " + partial);
        for (String scenario : List.of("mana-counter-full-life-pod", "mana-counter-low-yield-pod", "mana-counter-funded-pod")) {
            var finish = run(fixtures, scenario, 0, true, true, Map.of());
            require(finish.focalWin && count(finish, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3,
                    "stock-first Ballista must finish all three opponents: " + finish);
        }
        var protectedSeat = run(fixtures, "mana-counter-low-yield-pod", 0, true, true,
                Map.of("opponentLife", "2", "opponentBattlefield", "Leyline of Sanctity"));
        require(protectedSeat.decisions.isEmpty() && !protectedSeat.focalWin,
                "don't spend combo mana for a partial Ballista elimination: " + protectedSeat);
        var disrupted = run(fixtures, "mana-counter-full-life-pod", 0, true, true,
                Map.of("removeDuringUntap", "Freed from the Real", "opponentLife", "2"));
        require(count(disrupted, ComboPilot.Kind.LOOP_UNTAP) == 1 && count(disrupted, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 0,
                "losing the Aura during untap must stop the Ballista takeover: " + disrupted);

        var oracle = run(fixtures, "oracle-consultation", 0, true, true, Map.of());
        require(oracle.decisions.equals(ORACLE_WIN) && oracle.focalWin,
                "answer only the paid Oracle's own trigger and confirm the win: " + oracle);
        for (String scenario : List.of("missing-black-mana", "spell-limit", "trigger-suppressed")) {
            var noOracle = run(fixtures, scenario, 0, true, true, Map.of());
            require(noOracle.decisions.isEmpty() && !noOracle.oracleWin,
                    "leave interrupted or unfunded Oracle setups to stock: " + noOracle);
        }
        String witness = "coordinator-recover-payoff-witness";
        var recovery = Map.of("phase", "MAIN2", "hand", "Eternal Witness", "otherOpponentsLife", "49");
        var witnessStock = run(fixtures, witness, 0, false, false, recovery);
        var witnessCustom = run(fixtures, witness, 0, true, true, recovery);
        require(witnessCustom.battlefield.contains("Eternal Witness") && witnessCustom.hand.equals(witnessStock.hand)
                        && witnessCustom.graveyard.equals(witnessStock.graveyard)
                        && count(witnessCustom, ComboPilot.Kind.LOOP_RECOVERY_TARGET) == 0,
                "resolve Witness using stock's chosen target instead of redirecting an unready combo: " + witnessCustom);
        var silas = run(fixtures, "coordinator-recover-payoff-silas", 0, true, true, Map.of());
        require(silas.opponentLives.stream().mapToInt(Integer::intValue).sum() < 12
                        && count(silas, ComboPilot.Kind.LOOP_RECOVERY_TARGET) == 0,
                "allow Silas to attack but let stock choose its native cast permission: " + silas);
        System.out.println("PASS stock-first Thrasios delegates speculative tutors and native recovery, resolves funded Ballista and Oracle finishes");
        runStockFirstTutorCases(fixtures);
    }

    private static void runStockFirstTutorCases(Path fixtures) throws Exception {
        String basalt = "mana-counter-low-yield-pod";
        String deck = "Walking Ballista;Kinnan, Bonder Prodigy;Basalt Monolith;Island;Swamp;Forest;Island;Swamp";
        String engine = "Basalt Monolith;Kinnan, Bonder Prodigy";
        var exact = Map.of("hand", "Demonic Tutor", "battlefield", engine + ";Swamp;Swamp", "library", deck, "opponentLife", "2");
        var ballista = run(fixtures, basalt, 0, true, true, exact);
        require(ballista.decisions.contains(new ComboPilot.Decision("fixture:counter", SELECT_TUTOR_TARGET, "Walking Ballista"))
                        && ballista.focalWin && count(ballista, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3,
                "complete an installed engine by tutoring for Ballista and win the table: " + ballista);
        var blocked = new java.util.HashMap<>(exact);
        blocked.put("opponentBattlefield", "Leyline of Sanctity");
        var protectedSeat = run(fixtures, basalt, 0, true, true, blocked);
        require(count(protectedSeat, OFFER_TUTOR) == 0 && !protectedSeat.focalWin,
                "don't tutor for a partial Ballista payoff: " + protectedSeat);
        var absent = new java.util.HashMap<>(exact);
        absent.put("library", deck.substring(deck.indexOf(';') + 1));
        var failedSearch = run(fixtures, basalt, 0, true, true, absent);
        require(count(failedSearch, OFFER_TUTOR) == 1 && count(failedSearch, SELECT_TUTOR_TARGET) == 0
                        && count(failedSearch, ComboPilot.Kind.LOOP_DEPLOY) == 0 && !failedSearch.focalWin,
                "delegate a search if Forge does not reveal the exact target: " + failedSearch);

        var disrupted = new java.util.HashMap<>(exact);
        disrupted.put("removeDuringTutor", "Kinnan, Bonder Prodigy");
        var broken = run(fixtures, basalt, 0, true, true, disrupted);
        require(count(broken, OFFER_TUTOR) == 1 && count(broken, SELECT_TUTOR_TARGET) == 0
                        && broken.graveyard.contains("Kinnan, Bonder Prodigy") && !broken.focalWin,
                "revalidate the installed engine after interaction while the tutor is on the stack: " + broken);

        var support = Map.of("hand", "Demonic Tutor;Walking Ballista", "battlefield", "Basalt Monolith;Swamp;Swamp;Forest;Island;Island",
                "library", deck, "opponentLife", "2");
        var kinnan = run(fixtures, basalt, 0, true, true, support);
        require(kinnan.decisions.contains(new ComboPilot.Decision("fixture:counter", SELECT_TUTOR_TARGET, "Kinnan, Bonder Prodigy"))
                        && count(kinnan, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED) == 1 && kinnan.focalWin,
                "pay for the last support separately from the producer, deploy it, and finish: " + kinnan);
        var shortMana = new java.util.HashMap<>(support);
        shortMana.put("battlefield", "Basalt Monolith;Swamp;Forest;Island");
        var shortLine = run(fixtures, basalt, 0, true, true, shortMana);
        require(count(shortLine, OFFER_TUTOR) == 0 && count(shortLine, ComboPilot.Kind.LOOP_DEPLOY) == 0,
                "don't tutor when paying for it would use the producer or leave no way to deploy the target: " + shortLine);

        var beforeDraw = new java.util.HashMap<>(support);
        beforeDraw.put("phase", "UPKEEP");
        beforeDraw.put("throughTurn", "4");
        beforeDraw.put("hand", "Worldly Tutor;Walking Ballista");
        beforeDraw.put("battlefield", "Basalt Monolith;Forest;Forest;Island;Island");
        var drawn = run(fixtures, basalt, 0, true, true, beforeDraw);
        require(drawn.decisions.contains(new ComboPilot.Decision("fixture:counter", SELECT_TUTOR_TARGET, "Kinnan, Bonder Prodigy"))
                        && count(drawn, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED) == 1 && drawn.focalWin,
                "follow the exact Worldly Tutor through the natural draw into a win: " + drawn);

        var aura = run(fixtures, "mana-counter-full-life-pod", 0, true, true,
                Map.of("hand", "Demonic Tutor;Walking Ballista", "battlefield", "Faeburrow Elder;Island;Island;Swamp;Swamp;Swamp;Swamp",
                        "library", "Freed from the Real;Island;Swamp;Forest;Island;Swamp;Forest;Island;Swamp", "opponentLife", "2"));
        require(aura.decisions.contains(new ComboPilot.Decision("fixture:counter-aura", SELECT_TUTOR_TARGET, "Freed from the Real"))
                        && count(aura, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED) == 1 && aura.focalWin,
                "search for and legally attach the last missing untap Aura: " + aura);

        var oracleLine = Map.of("manaRecipe", "fixture:counter", "withReviewedPlans", "true", "hand", "Demonic Tutor;Demonic Consultation",
                "battlefield", "Island;Island;Island;Island;Swamp;Swamp;Swamp;Forest",
                "library", "Thassa's Oracle;Island;Swamp;Forest;Island;Swamp;Forest;Island;Swamp");
        var oracle = run(fixtures, "oracle-consultation", 0, true, true, oracleLine);
        require(oracle.decisions.contains(new ComboPilot.Decision(ORACLE_PLAN.id(), SELECT_TUTOR_TARGET, ORACLE))
                        && oracle.oracleWin && oracle.focalWin,
                "tutor for the missing Oracle, cast both spells, and confirm the Forge win: " + oracle);
        var oracleShort = new java.util.HashMap<>(oracleLine);
        oracleShort.put("battlefield", "Island;Island;Swamp;Island|Tapped");
        var noReserve = run(fixtures, "oracle-consultation", 0, true, true, oracleShort);
        require(count(noReserve, OFFER_TUTOR) == 0 && !noReserve.oracleWin,
                "don't spend the basic mana Oracle and Consultation need on the search itself: " + noReserve);
        System.out.println("PASS stock-first Thrasios selects funded last pieces and leaves blocked, short, or failed searches to Forge");
    }

    private static void runRecipeCoverageCases(Path fixtures) throws Exception {
        var recasts = ManaLoopRecipe.loadFile(fixtures.resolve("top-recast.tsv"));
        var top = "Sensei's Divining Top";
        var forge = "Mystic Forge";
        var sun = "The Immortal Sun";
        var full = PilotMatch.recipeCoverage(1, Set.of(top, forge, sun, ORACLE, CONSULTATION), Set.of(), recasts);
        require(full.eligibleWithFile() && full.builtInPlans().equals(List.of(ORACLE_PLAN.id()))
                        && full.matchingRecipes().equals(List.of("fixture:sun"))
                        && full.plans().equals(List.of(ORACLE_PLAN.id(), "fixture:sun"))
                        && ComboCoordinator.VERSION.equals(full.policy()),
                "coverage must separate built-ins from matching recipes: " + full);
        var builtInOnly = PilotMatch.recipeCoverage(2, Set.of(top, sun, ORACLE, CONSULTATION), Set.of(forge), recasts);
        require(!builtInOnly.eligibleWithFile() && builtInOnly.policy() == null
                        && builtInOnly.builtInPlans().equals(List.of(ORACLE_PLAN.id()))
                        && builtInOnly.matchingRecipes().isEmpty(),
                "a built-in alone does not admit a supplied TSV; recast pieces must be in the mainboard");
        var persists = ManaLoopRecipe.loadFile(fixtures.resolve("persist-mill.tsv"));
        var persist = PilotMatch.recipeCoverage(3, Set.of("Twilight Shepherd", "Altar of Dementia"),
                Set.of("Giada, Font of Hope"), persists);
        require(persist.matchingRecipes().equals(List.of("fixture:persist-giada", "fixture:persist-commander-tutor"))
                        && ComboCoordinator.VERSION.equals(persist.policy()),
                "coverage must accept a persist support commander");
        var wrongZone = PilotMatch.recipeCoverage(4, Set.of("Giada, Font of Hope", "Altar of Dementia"),
                Set.of("Twilight Shepherd"), persists);
        require(!wrongZone.eligibleWithFile() && wrongZone.plans().isEmpty(),
                "coverage must not accept the recur target in the command zone");
        var mana = ManaLoopRecipe.loadFile(fixtures.resolve("shuffled/recipes.tsv"));
        var supported = PilotMatch.recipeCoverage(5, Set.of("Basalt Monolith", "Staff of Domination"),
                Set.of("Kinnan, Bonder Prodigy"), mana);
        require(supported.matchingRecipes().equals(List.of("feasibility:basalt"))
                        && ComboCoordinator.VERSION.equals(supported.policy()),
                "coverage must accept a mana support commander");
        System.out.println("PASS shared recipe coverage and zone eligibility");
    }

    private static void runPersistCases(Path fixtures) throws Exception {
        for (String scenario : List.of("persist-unicorn", "persist-giada", "persist-ranger", "persist-assembly")) {
            var result = run(fixtures, scenario, 2, true);
            int count = scenario.equals("persist-giada") ? 3 : 6;
            require(result.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.PERSIST_CYCLE_RESOLVED).count() == count
                    && result.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.PERSIST_ALL_AVAILABLE).count() == 1
                    && result.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.PERSIST_ASSEMBLED).count() == 1
                    && result.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.PERSIST_LIBRARY_EMPTIED)
                    .map(ComboPilot.Decision::card).sorted().toList().equals(List.of("Seat 1", "Seat 2", "Seat 4"))
                    && result.opponentLibraries.equals(List.of(0, 0, 0)) && result.eliminatedSeats.isEmpty(),
                    scenario + " must recur the same creature and mill the pod without fabricating a win: " + result);
            if (scenario.equals("persist-assembly")) {
                requireSetup(result, "fixture:persist-unicorn", ComboSetup.Stage.DEPLOY,
                        ComboSetup.Status.OFFERED, "Lesser Masticore");
            }
            System.out.println("PASS " + scenario);
        }
        for (String scenario : List.of("persist-exile", "persist-no-support", "persist-locked")) {
            var result = run(fixtures, scenario, 0, true);
            var expected = scenario.equals("persist-no-support") ? List.of()
                    : List.of(ComboPilot.Kind.PERSIST_ALL_AVAILABLE, ComboPilot.Kind.PERSIST_ASSEMBLED);
            require(result.decisions.stream().map(ComboPilot.Decision::kind).toList().equals(expected)
                            && result.opponentLibraries.equals(List.of(4, 4, 4)),
                    scenario + " must not attempt a blocked cycle: " + result);
            if (scenario.equals("persist-no-support")) {
                requireSetup(result, "fixture:persist-unicorn", ComboSetup.Stage.DEPLOY,
                        ComboSetup.Status.MISSING_PIECE, "Good-Fortune Unicorn");
            }
            System.out.println("PASS " + scenario);
        }
        var unrelated = run(fixtures, "persist-giada-unrelated-replacement", 2, true);
        require(count(unrelated, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 3
                        && unrelated.opponentLibraries.equals(List.of(0, 0, 0)),
                "a replacement that only affects Blightsteel must not block deploying or using Altar: " + unrelated);
        System.out.println("PASS persist-giada-unrelated-replacement");

        var marked = run(fixtures, "persist-giada-marked", 2, true);
        require(count(marked, ComboPilot.Kind.PERSIST_ASSEMBLED) == 1
                        && count(marked, ComboPilot.Kind.PERSIST_SACRIFICE) == 0
                        && marked.opponentLibraries.equals(List.of(4, 4, 4))
                        && marked.battlefield.contains("Twilight Shepherd"),
                "do not spend an assembled creature that cannot persist with a -1/-1 counter: " + marked);
        requireSetup(marked, "fixture:persist-giada", ComboSetup.Stage.EXECUTE,
                ComboSetup.Status.PERSIST_COUNTER_PRESENT, "Twilight Shepherd");
        System.out.println("PASS persist-giada-marked");

        var paragon = run(fixtures, "persist-giada-paragon", 1, true);
        var station = new ComboPilot.Decision("413-1681-4140", ComboPilot.Kind.PERSIST_DEPLOY, "Blasting Station");
        var shepherd = new ComboPilot.Decision("413-1681-4140", ComboPilot.Kind.PERSIST_DEPLOY, "Twilight Shepherd");
        require(paragon.decisions.indexOf(station) >= 0
                        && paragon.decisions.indexOf(shepherd) > paragon.decisions.indexOf(station)
                        && count(paragon, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6 && paragon.focalWin,
                "cast the outlet from the graveyard, deploy Shepherd, and win through native damage: " + paragon);
        System.out.println("PASS persist-giada-paragon");

        var paragonBlocked = run(fixtures, "persist-giada-paragon-blocked", 1, true);
        require(paragonBlocked.graveyard.contains("Blasting Station")
                        && !paragonBlocked.decisions.contains(station) && paragonBlocked.hand.contains("Twilight Shepherd")
                        && paragonBlocked.opponentLives.equals(List.of(2, 2, 2)),
                "a native permission cannot bypass Cage or deploy Shepherd without the outlet: " + paragonBlocked);
        System.out.println("PASS persist-giada-paragon-blocked");

        var deathTrigger = run(fixtures, "persist-giada-death-trigger", 0, true);
        require(count(deathTrigger, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 3
                        && deathTrigger.opponentLibraries.equals(List.of(0, 0, 0))
                        && deathTrigger.battlefield.contains("Twilight Shepherd") && !deathTrigger.focalWin,
                "an unrelated death trigger must not stop Giada from milling all three libraries: " + deathTrigger);
        System.out.println("PASS persist-giada-death-trigger");

        var stolen = run(fixtures, "persist-giada-stolen-return", 0, true);
        require(count(stolen, ComboPilot.Kind.PERSIST_SACRIFICE) == 1
                        && count(stolen, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 0
                        && stolen.opponentLibraries.equals(List.of(0, 4, 4))
                        && !stolen.battlefield.contains("Twilight Shepherd")
                        && stolen.decisions.contains(new ComboPilot.Decision("fixture:persist-giada",
                                ComboPilot.Kind.PERSIST_RETURN_UNCONFIRMED, "Twilight Shepherd")),
                "a real theft effect mills once without proving a persist return: " + stolen);
        System.out.println("PASS persist-giada-stolen-return");

        var disrupted = run(fixtures, "persist-disrupted", 0, true);
        require(count(disrupted, ComboPilot.Kind.PERSIST_SACRIFICE) == 1
                        && count(disrupted, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 0
                        && disrupted.decisions.contains(new ComboPilot.Decision("fixture:persist-unicorn",
                                ComboPilot.Kind.PERSIST_NOT_REPEATABLE, "Lesser Masticore")),
                "losing counter support before persist returns must leave the creature unable to repeat: " + disrupted);
        System.out.println("PASS persist-disrupted");
        for (String scenario : List.of("persist-enlightened", "persist-worldly", "persist-vampiric", "persist-command")) {
            var result = run(fixtures, scenario, 0, true);
            String expected = switch (scenario) {
                case "persist-worldly" -> "Good-Fortune Unicorn";
                case "persist-vampiric" -> "Lesser Masticore";
                default -> "Altar of Dementia";
            };
            require(result.decisions.stream().anyMatch(d -> d.kind() == SELECT_TUTOR_TARGET && d.card().equals(expected))
                    && result.library.get(0).equals(expected) && !result.hand.contains(expected),
                    scenario + " must find the allowed combo piece and put it on top: " + result);
            System.out.println("PASS " + scenario);
        }
        for (String scenario : List.of("persist-tutor-wrong-type", "persist-tutor-exiled")) {
            var result = run(fixtures, scenario, 0, true);
            require(result.decisions.stream().noneMatch(d -> d.kind() == OFFER_TUTOR || d.kind() == SELECT_TUTOR_TARGET),
                    scenario + " must not offer a guided search: " + result);
            if (scenario.equals("persist-tutor-wrong-type")) {
                requireSetup(result, "fixture:persist-tutors", ComboSetup.Stage.TUTOR,
                        ComboSetup.Status.NO_LEGAL_ACTION, "Good-Fortune Unicorn");
            } else {
                requireSetup(result, "fixture:persist-tutors", ComboSetup.Stage.TUTOR,
                        ComboSetup.Status.NO_TARGET, null);
            }
            System.out.println("PASS " + scenario);
        }
    }

    private static void runDrawAccessCases(Path fixtures) throws Exception {
        String damage = "413-1681-4140";
        String mill = "spellbook:1681";
        String ring = ComboDrawAccess.SOURCE;
        var early = run(fixtures, "persist-draw-early", 0, true);
        require(early.decisions.contains(new ComboPilot.Decision(damage, ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET, ring))
                        && early.library.get(0).equals(ring) && early.graveyard.contains("Enlightened Tutor")
                        && count(early, SELECT_TUTOR_TARGET) == 0,
                "with only Giada available, prioritize the Ring before choosing an outlet: " + early);
        System.out.println("PASS persist-draw-early");

        var complete = run(fixtures, "persist-draw-complete-first", 0, true);
        require(complete.decisions.contains(new ComboPilot.Decision(damage, SELECT_TUTOR_TARGET, "Blasting Station"))
                        && complete.library.get(0).equals("Blasting Station")
                        && count(complete, ComboPilot.Kind.PLAN_DRAW_TUTOR_OFFER) == 0,
                "find a payable, exact finishing target over the draw engine: " + complete);
        System.out.println("PASS persist-draw-complete-first");

        var covered = run(fixtures, "persist-draw-covered", 0, true);
        require(covered.decisions.contains(new ComboPilot.Decision(damage, SELECT_TUTOR_TARGET, "Blasting Station"))
                        && covered.library.get(0).equals("Blasting Station")
                        && count(covered, ComboPilot.Kind.PLAN_DRAW_TUTOR_OFFER) == 0,
                "keep direct searches when payable tutors can cover both missing pieces: " + covered);
        System.out.println("PASS persist-draw-covered");

        var tutored = run(fixtures, "persist-draw-tutor", 0, true);
        require(tutored.decisions.contains(new ComboPilot.Decision(mill, ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET, ring))
                        && tutored.library.get(0).equals(ring) && tutored.graveyard.contains("Enlightened Tutor"),
                "spend the native tutor on draw access, not a second outlet with the same missing creature: " + tutored);
        requireSetup(tutored, mill, ComboSetup.Stage.TUTOR, ComboSetup.Status.DRAW_SOURCE_SELECTED, ring);
        System.out.println("PASS persist-draw-tutor");

        var fair = run(fixtures, "persist-draw-fair", 0, true);
        require(fair.decisions.contains(new ComboPilot.Decision(damage, ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET, ring))
                        && fair.hand.contains(ring) && fair.graveyard.contains("Inventors' Fair"),
                "pay and sacrifice Fair to put the draw source in hand without an extra outlet search: " + fair);
        System.out.println("PASS persist-draw-fair");

        var absent = run(fixtures, "persist-draw-no-source", 0, true);
        require(count(absent, ComboPilot.Kind.PLAN_DRAW_TUTOR_OFFER) == 0
                        && absent.decisions.contains(new ComboPilot.Decision(damage, SELECT_TUTOR_TARGET, "Blasting Station")),
                "do not plan a draw-engine search when the submitted deck lacks that card: " + absent);
        System.out.println("PASS persist-draw-no-source");

        String shepherd = "Twilight Shepherd";
        var found = new ComboPilot.Decision(damage, ComboPilot.Kind.PLAN_DRAW_FOUND, shepherd);
        var cast = new ComboPilot.Decision(damage, ComboPilot.Kind.PERSIST_DEPLOY, shepherd);
        var two = run(fixtures, "persist-draw-two-pieces", 0, true);
        require(two.decisions.contains(new ComboPilot.Decision(damage, ComboPilot.Kind.PLAN_DRAW_FOUND, "Blasting Station"))
                        && two.decisions.indexOf(found) >= 0 && two.decisions.indexOf(cast) > two.decisions.indexOf(found)
                        && count(two, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6 && two.focalWin,
                "draw both outstanding pieces with one native Ring activation, assemble, and win: " + two);
        System.out.println("PASS persist-draw-two-pieces");

        var win = run(fixtures, "persist-draw-win", 0, true);
        require(win.decisions.indexOf(found) >= 0 && win.decisions.indexOf(cast) > win.decisions.indexOf(found)
                        && count(win, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6 && win.focalWin,
                "cast Ring, draw Shepherd, and win through native persist damage: " + win);
        System.out.println("PASS persist-draw-win");

        var blocked = run(fixtures, "persist-draw-blocked", 0, true);
        require(count(blocked, ComboPilot.Kind.PLAN_DRAW_ACTIVATE) == 0 && blocked.library.get(0).equals(shepherd),
                "do not try a prohibited draw activation: " + blocked);
        System.out.println("PASS persist-draw-blocked");

        var miss = run(fixtures, "persist-draw-miss", 0, true);
        require(miss.decisions.contains(new ComboPilot.Decision(damage, ComboPilot.Kind.PLAN_DRAW_ACTIVATE, ring))
                        && !miss.decisions.contains(found) && miss.library.get(0).equals(shepherd),
                "use the same action before seeing the draw, and do not claim a miss found Shepherd: " + miss);
        System.out.println("PASS persist-draw-miss");

        var exact = run(fixtures, "persist-draw-exact-tutor", 0, true);
        var target = new ComboPilot.Decision("fixture:persist-tutors", SELECT_TUTOR_TARGET, "Lesser Masticore");
        var useRing = new ComboPilot.Decision("fixture:persist-tutors", ComboPilot.Kind.PLAN_DRAW_ACTIVATE, ring);
        require(exact.decisions.indexOf(target) >= 0 && exact.decisions.indexOf(useRing) > exact.decisions.indexOf(target)
                        && exact.hand.contains("Lesser Masticore"),
                "prefer a legal exact tutor to a blind draw, then draw the tutored card normally: " + exact);
        System.out.println("PASS persist-draw-exact-tutor");
    }

    private static void runSharedAssemblyAccessCases(Path fixtures) throws Exception {
        var mana = run(fixtures, "assembly-ponder-payoff", 0, true);
        require(mana.focalWin && count(mana, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3,
                "draw the missing engine with Ponder and resolve lethal Ballista damage in the same main phase: " + mana);
        System.out.println("PASS assembly-ponder-payoff");

        var recast = run(fixtures, "assembly-scry-recast", 0, true);
        require(recast.battlefield.contains("Future Sight") && count(recast, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) > 0,
                "keep the revealed permission in the native scry, draw and cast it, then resolve a recast: " + recast);
        System.out.println("PASS assembly-scry-recast");

        var persist = run(fixtures, "assembly-passive-draw", 0, true);
        require(persist.battlefield.contains("Esper Sentinel") && persist.hand.contains("Serra Paragon"),
                "while missing Shepherd, spend the available mana on repeatable draw rather than Serra: " + persist);
        System.out.println("PASS assembly-passive-draw");
    }

    private static void runPreDrawTutorCases(Path fixtures) throws Exception {
        String plan = "413-1681-4140";
        String ring = ComboDrawAccess.SOURCE;
        var found = new ComboPilot.Decision(plan, ComboPilot.Kind.PLAN_DRAW_TUTOR_TARGET, ring);
        for (String scenario : List.of("persist-draw-end-step", "persist-draw-upkeep")) {
            var position = run(fixtures, scenario, 0, true);
            boolean ringReached = scenario.equals("persist-draw-upkeep") ? position.hand.contains(ring)
                    : position.library.get(0).equals(ring);
            require(position.decisions.contains(found) && ringReached && position.graveyard.contains("Enlightened Tutor"),
                    scenario + " must use the legal native instant before the draw: " + position);
            requireSetup(position, plan, ComboSetup.Stage.TUTOR, ComboSetup.Status.DRAW_SOURCE_SELECTED, ring);
            System.out.println("PASS " + scenario);
        }

        var reserved = run(fixtures, "persist-draw-reserved", 0, true);
        require(reserved.decisions.contains(found) && reserved.hand.contains(ring) && reserved.hand.size() == 1,
                "keep the selected top card through the turn change and optional Land Tax search: " + reserved);
        System.out.println("PASS persist-draw-reserved");

        var otherEnd = run(fixtures, "persist-draw-other-end", 0, true);
        require(count(otherEnd, ComboPilot.Kind.PLAN_DRAW_TUTOR_OFFER) == 0,
                "do not begin a guided search on an end step with another opponent still to act: " + otherEnd);
        System.out.println("PASS persist-draw-other-end");

        var sorcery = run(fixtures, "persist-draw-sorcery-upkeep", 0, true);
        require(sorcery.hand.containsAll(List.of("Demonic Tutor", "Plains"))
                        && sorcery.library.get(0).equals("Blasting Station") && count(sorcery, OFFER_TUTOR) == 0,
                "an exact target does not make a sorcery tutor legal at upkeep: " + sorcery);
        System.out.println("PASS persist-draw-sorcery-upkeep");
    }

    private static void runNativeSearchCases(Path fixtures) throws Exception {
        var mana = run(fixtures, "native-search-mana", 0, true);
        require(mana.decisions.contains(new ComboPilot.Decision("fixture:discount-ballista", PLAN_NATIVE_SEARCH_TARGET,
                        "Basalt Monolith")) && mana.battlefield.contains("Basalt Monolith")
                        && count(mana, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3 && mana.focalWin,
                "use the native Trophy Mage search to start the mana engine and win: " + mana);
        System.out.println("PASS native-search-mana");

        var recast = run(fixtures, "native-search-recast", 0, true);
        require(recast.decisions.contains(new ComboPilot.Decision("fixture:forge", PLAN_NATIVE_SEARCH_TARGET,
                        "Sensei's Divining Top")) && count(recast, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) > 0,
                "put the legal Top onto the battlefield with Whir and resolve a recast cycle: " + recast);
        System.out.println("PASS native-search-recast");

        var persist = run(fixtures, "native-search-persist", 0, true);
        require(persist.decisions.contains(new ComboPilot.Decision("413-1681-4140", PLAN_NATIVE_SEARCH_TARGET,
                        "Blasting Station")) && count(persist, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6
                        && persist.focalWin,
                "turn an already stacked tutor into a Ring draw, then assemble and win: " + persist);
        System.out.println("PASS native-search-persist");

        var zero = run(fixtures, "native-search-no-zero-payoff", 0, true);
        require(zero.graveyard.contains("Whir of Invention") && count(zero, PLAN_NATIVE_SEARCH_TARGET) == 0,
                "do not steer a battlefield search toward an unfunded X-cost payoff: " + zero);
        System.out.println("PASS native-search-no-zero-payoff");
    }

    private static void runCoordinatorCases(Path fixtures) throws Exception {
        var persistId = "fixture:persist-tutors";
        var persist = run(fixtures, "coordinator-persist-tutor-to-payoff", 0, true);
        var findOutlet = new ComboPilot.Decision(persistId, SELECT_TUTOR_TARGET, "Altar of Dementia");
        var playOutlet = new ComboPilot.Decision(persistId, ComboPilot.Kind.PERSIST_DEPLOY, "Altar of Dementia");
        int found = persist.decisions.indexOf(findOutlet);
        require(found >= 0 && persist.decisions.indexOf(playOutlet) > found
                        && persist.battlefield.contains("Altar of Dementia")
                        && persist.opponentLibraries.equals(List.of(0, 0, 0))
                        && count(persist, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) > 0,
                "draw the tutored outlet next turn, deploy it, and mill the pod with real persist cycles: " + persist);
        requireSetup(persist, persistId, ComboSetup.Stage.PLAN, ComboSetup.Status.PLAN_READY, null);
        System.out.println("PASS coordinator-persist-tutor-to-payoff");

        var switched = run(fixtures, "coordinator-switch-after-persist", 0, true);
        var manaId = "fixture:discount-ballista";
        int sacrificed = switched.decisions.indexOf(new ComboPilot.Decision(persistId,
                ComboPilot.Kind.PERSIST_SACRIFICE, "Altar of Dementia"));
        int tutored = switched.decisions.indexOf(new ComboPilot.Decision(manaId, SELECT_TUTOR_TARGET, "Walking Ballista"));
        require(sacrificed >= 0 && tutored > sacrificed && count(switched, ComboPilot.Kind.PERSIST_SACRIFICE) == 1
                        && count(switched, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 0
                        && count(switched, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3 && switched.focalWin,
                "finish resolving disruption, release persist, then tutor and fund a lethal Ballista pod win: " + switched);
        requireSetup(switched, persistId, ComboSetup.Stage.PLAN, ComboSetup.Status.PLAN_INACCESSIBLE, "Good-Fortune Unicorn");
        System.out.println("PASS coordinator-switch-after-persist");

        var persistTutor = run(fixtures, "coordinator-legal-persist-tutor", 0, true);
        require(persistTutor.decisions.contains(findOutlet) && persistTutor.library.get(0).equals("Altar of Dementia")
                        && persistTutor.hand.containsAll(List.of("Bolas's Citadel", "Aetherflux Reservoir")),
                "resolve the payable persist tutor instead of waiting for two unpayable recast spells: " + persistTutor);
        System.out.println("PASS coordinator-legal-persist-tutor");

        var recastTutor = run(fixtures, "coordinator-legal-recast-tutor", 0, true);
        require(recastTutor.decisions.contains(new ComboPilot.Decision("fixture:life-payoff", SELECT_TUTOR_TARGET,
                        "Bolas's Citadel")) && recastTutor.hand.contains("Bolas's Citadel")
                        && recastTutor.graveyard.contains("Basalt Monolith"),
                "resolve the payable recast tutor when Ruins can't pay for recovery: " + recastTutor);
        System.out.println("PASS coordinator-legal-recast-tutor");

        var manaPayoff = run(fixtures, "coordinator-legal-mana-payoff", 0, true);
        require(count(manaPayoff, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3 && manaPayoff.focalWin,
                "fund Ballista for all opponents instead of waiting for a tapped Top: " + manaPayoff);
        System.out.println("PASS coordinator-legal-mana-payoff");
    }

    private static void runPayoffRecoveryCases(Path fixtures) throws Exception {
        String recipe = "fixture:discount-ballista";
        String ballista = "Walking Ballista";
        var lethal = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED, ballista);
        var witness = run(fixtures, "coordinator-recover-payoff-witness", 0, true);
        var returned = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_RECOVERY_RESOLVED, ballista);
        int killed = witness.decisions.indexOf(lethal);
        require(witness.decisions.indexOf(returned) >= 0 && killed > witness.decisions.indexOf(returned)
                        && witness.decisions.subList(0, killed).stream().noneMatch(d -> d.kind() == OFFER_TUTOR)
                        && !witness.eliminatedSeats.isEmpty() && witness.graveyard.contains("Sol Ring"),
                "recover the missing payoff instead of spending priority on the competing tutor: " + witness);
        System.out.println("PASS coordinator-recover-payoff-witness");

        var ruins = run(fixtures, "coordinator-recover-payoff-ruins", 0, true);
        var beforeDraw = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_RECOVERY_UPKEEP_RESOLVED, ballista);
        require(ruins.decisions.indexOf(beforeDraw) >= 0 && ruins.decisions.indexOf(lethal) > ruins.decisions.indexOf(beforeDraw)
                        && !ruins.eliminatedSeats.isEmpty(),
                "put the payoff on top at upkeep, draw it and fund lethal damage that turn: " + ruins);
        System.out.println("PASS coordinator-recover-payoff-ruins");

        for (String scenario : List.of("coordinator-recover-payoff-emry", "coordinator-recover-payoff-silas")) {
            var permission = run(fixtures, scenario, 0, true);
            var recast = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_RECOVERY_CAST, ballista);
            var resolved = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED, ballista);
            int entered = permission.decisions.indexOf(resolved);
            require(permission.decisions.indexOf(recast) >= 0 && entered > permission.decisions.indexOf(recast)
                            && permission.decisions.contains(returned) && permission.decisions.indexOf(lethal) > entered
                            && !permission.eliminatedSeats.isEmpty(),
                    "cast the payoff from its graveyard with funded X, not zero: " + scenario + " " + permission);
            System.out.println("PASS " + scenario);
        }

        var fixed = run(fixtures, "coordinator-recover-payoff-fixed", 0, true);
        require(fixed.decisions.contains(new ComboPilot.Decision("fixture:discount-artifact", ComboPilot.Kind.LOOP_RECOVERY_CAST,
                        "Staff of Domination")) && fixed.battlefield.contains("Staff of Domination")
                        && count(fixed, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) > 0,
                "recast a fixed-cost payoff and resolve its native draw: " + fixed);
        System.out.println("PASS coordinator-recover-payoff-fixed");

        var blocked = run(fixtures, "coordinator-recover-payoff-blocked", 0, true);
        require(blocked.graveyard.contains(ballista) && blocked.library.get(0).equals("Altar of Dementia")
                        && count(blocked, ComboPilot.Kind.LOOP_RECOVERY_OFFER) == 0
                        && blocked.decisions.contains(new ComboPilot.Decision("fixture:persist-tutors", SELECT_TUTOR_TARGET,
                                "Altar of Dementia")),
                "prefer a legal alternate when a graveyard effect cannot target the payoff: " + blocked);
        System.out.println("PASS coordinator-recover-payoff-blocked");
    }

    private static void runPartialAssemblyCases(Path fixtures) throws Exception {
        String recast = "fixture:forge";
        String top = "Sensei's Divining Top";
        var seed = run(fixtures, "partial-recast-fabricate", 0, true);
        var deployTop = new ComboPilot.Decision(recast, ComboPilot.Kind.RECAST_DEPLOY, top);
        require(seed.decisions.equals(List.of(new ComboPilot.Decision(recast, OFFER_TUTOR, "Fabricate"),
                        new ComboPilot.Decision(recast, SELECT_TUTOR_TARGET, top), deployTop))
                        && seed.battlefield.contains(top) && seed.library.contains("Mystic Forge"),
                "Fabricate must seed Top, then legally deploy it before either partner is available: " + seed);
        requireSetup(seed, recast, ComboSetup.Stage.TUTOR, ComboSetup.Status.SEED_TARGET_SELECTED, top);
        System.out.println("PASS partial-recast-fabricate");

        var seek = run(fixtures, "partial-recast-enlightened", 0, true);
        require(seek.decisions.equals(List.of(new ComboPilot.Decision(recast, OFFER_TUTOR, "Enlightened Tutor"),
                        new ComboPilot.Decision(recast, SELECT_TUTOR_TARGET, "Mystic Forge"), deployTop))
                        && seek.library.get(0).equals("Mystic Forge") && seek.battlefield.contains(top),
                "Enlightened Tutor must advance the recast line without its discount and leave Forge on top: " + seek);
        requireSetup(seek, recast, ComboSetup.Stage.TUTOR, ComboSetup.Status.PARTIAL_TARGET_SELECTED, "Mystic Forge");
        System.out.println("PASS partial-recast-enlightened");

        String persist = "413-1681-4140";
        String giada = "Giada, Font of Hope";
        var outlet = new ComboPilot.Decision(persist, SELECT_TUTOR_TARGET, "Blasting Station");
        var deployGiada = new ComboPilot.Decision(persist, ComboPilot.Kind.PERSIST_DEPLOY, giada);
        for (String scenario : List.of("partial-persist-station", "partial-persist-commander-tax")) {
            var position = run(fixtures, scenario, 0, true);
            boolean taxed = scenario.endsWith("tax");
            require(position.decisions.contains(outlet) && position.library.get(0).equals("Blasting Station")
                            && position.library.contains("Twilight Shepherd")
                            && position.decisions.contains(deployGiada) != taxed && position.battlefield.contains(giada) != taxed,
                    scenario + " must find the outlet before Shepherd and deploy Giada only if she can be paid for: " + position);
            requireSetup(position, persist, ComboSetup.Stage.TUTOR, ComboSetup.Status.PARTIAL_TARGET_SELECTED, "Blasting Station");
            if (taxed) requireSetup(position, persist, ComboSetup.Stage.DEPLOY, ComboSetup.Status.NO_LEGAL_ACTION, giada);
            System.out.println("PASS " + scenario);
        }
    }

    private static void runNativeContinuationCases(Path fixtures) throws Exception {
        String station = "Blasting Station";
        String fair = "Inventors' Fair";
        for (String scenario : List.of("persist-inventors-fair", "persist-inventors-fair-short")) {
            var position = run(fixtures, scenario, 0, true);
            boolean payable = !scenario.endsWith("short");
            require(payable ? position.hand.contains(station) && position.graveyard.contains(fair)
                            && position.decisions.contains(new ComboPilot.Decision("413-1681-4140", SELECT_TUTOR_TARGET, station))
                            : position.battlefield.contains(fair) && position.library.contains(station)
                                && position.decisions.stream().noneMatch(d -> d.kind() == OFFER_TUTOR),
                    "Fair must find the outlet only if four other mana can pay for its tap-and-sacrifice ability: " + position);
            System.out.println("PASS " + scenario);
        }

        var chapter = run(fixtures, "recast-saga-seed", 0, true);
        String top = "Sensei's Divining Top";
        require(chapter.battlefield.contains(top) && chapter.library.contains("Springleaf Drum")
                        && chapter.decisions.contains(new ComboPilot.Decision("fixture:forge", PLAN_NATIVE_SEARCH_TARGET, top)),
                "the native Saga chapter must seed Top rather than a stock artifact: " + chapter);
        System.out.println("PASS recast-saga-seed");

        var chain = run(fixtures, "coordinator-recover-engine-and-payoff", 0, true);
        var recoveredEngine = new ComboPilot.Decision("fixture:counter", ComboPilot.Kind.LOOP_RECOVERY_RESOLVED, "Basalt Monolith");
        var recoveredPayoff = new ComboPilot.Decision("fixture:counter", ComboPilot.Kind.LOOP_RECOVERY_RESOLVED, "Walking Ballista");
        int recoveredAt = chain.decisions.indexOf(recoveredEngine);
        require(recoveredAt >= 0 && chain.decisions.indexOf(recoveredPayoff) > recoveredAt
                        && chain.focalWin && count(chain, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3,
                "recover both missing cards via distinct legal actions and resolve the native payoff that phase: " + chain);
        System.out.println("PASS coordinator-recover-engine-and-payoff");

        var mill = run(fixtures, "mana-counter-untap-mill", 0, true);
        require(count(mill, ComboPilot.Kind.LOOP_FUND_PAYOFF) == 1 && count(mill, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 1
                        && mill.eliminatedSeats.equals(List.of(2)) && mill.librarySize > 0,
                "fund only a safe elimination through real untap triggers, without milling the last card: " + mill);
        System.out.println("PASS mana-counter-untap-mill");
    }

    private static void runSameTurnConversionCases(Path fixtures) throws Exception {
        var funded = run(fixtures, "mana-counter-funded-pod", 0, true);
        require(funded.focalWin && count(funded, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3
                        && count(funded, ComboPilot.Kind.LOOP_TAP) == 0
                        && count(funded, ComboPilot.Kind.LOOP_FUND_PAYOFF) == 0,
                "score the native win using existing counters even with the producer tapped: " + funded);
        System.out.println("PASS mana-counter-funded-pod");

        for (String scenario : List.of("mana-counter-full-life-pod", "mana-counter-low-yield-pod")) {
            var fullLife = run(fixtures, scenario, 0, true);
            require(fullLife.focalWin && count(fullLife, ComboPilot.Kind.LOOP_FUND_PAYOFF) == 1
                            && count(fullLife, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3
                            && count(fullLife, ComboPilot.Kind.LOOP_PAYOFF) == 120,
                    scenario + " must fund all three 40-life opponents in one X cast and resolve every shot: " + fullLife);
            System.out.println("PASS " + scenario);
        }

        for (String scenario : List.of("mana-counter-bloom-freed-pod", "mana-counter-bloom-pemmin-pod")) {
            String aura = scenario.equals("mana-counter-bloom-freed-pod") ? "Freed from the Real" : "Pemmin's Aura";
            var assembled = run(fixtures, scenario, 0, true);
            require(assembled.decisions.stream().anyMatch(d -> d.kind() == ComboPilot.Kind.LOOP_DEPLOY_RESOLVED
                            && d.card().equals(aura)) && assembled.focalWin
                            && count(assembled, ComboPilot.Kind.LOOP_FUND_PAYOFF) == 1
                            && count(assembled, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == POD_SIZE - 1,
                    scenario + " must attach the aura to Bloom Tender and fund Ballista against the full pod: " + assembled);

            var disrupted = run(fixtures, scenario, 0, true, false, Map.of("removeDuringUntap", aura));
            require(disrupted.graveyard.contains(aura) && !disrupted.focalWin
                            && count(disrupted, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 0,
                    scenario + " must abandon the Ballista finish when the aura is removed during untap: " + disrupted);
            System.out.println("PASS " + scenario);
        }

        var mana = run(fixtures, "coordinator-mana-tutor-chain", 0, true);
        var manaTargets = mana.decisions.stream().filter(d -> d.kind() == SELECT_TUTOR_TARGET).map(ComboPilot.Decision::card).toList();
        require(manaTargets.equals(List.of("Forensic Gadgeteer", "Walking Ballista")) && mana.focalWin
                        && count(mana, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 3,
                "two different legal tutors must find engine and payoff in the same main phase: " + mana);
        System.out.println("PASS coordinator-mana-tutor-chain");

        var recast = run(fixtures, "coordinator-recast-tutor-chain", 0, true);
        var recastTargets = recast.decisions.stream().filter(d -> d.kind() == SELECT_TUTOR_TARGET).map(ComboPilot.Decision::card).toList();
        require(recastTargets.equals(List.of("Bolas's Citadel", "Aetherflux Reservoir")) && recast.focalWin
                        && count(recast, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3,
                "two different legal tutors must assemble recast and resolve its native payoff: " + recast);
        System.out.println("PASS coordinator-recast-tutor-chain");

        var persist = run(fixtures, "persist-damage-full-pod", 0, true);
        require(persist.focalWin && persist.eliminatedSeats.size() == 3
                        && count(persist, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 120,
                "the persist route must finish a full-life pod in one turn, not stop after one elimination: " + persist);
        System.out.println("PASS persist-damage-full-pod");

        var forge = run(fixtures, "recast-free-reservoir-pod", 0, true);
        require(forge.focalWin && forge.eliminatedSeats.size() == 3
                        && forge.decisions.contains(new ComboPilot.Decision(
                                "fixture:forge-payoff", SELECT_TUTOR_TARGET, "Mystic Forge"))
                        && count(forge, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3,
                "tutor for the missing engine piece, deploy Reservoir, and finish a full-life pod: " + forge);
        System.out.println("PASS recast-free-reservoir-pod");

        var noBattery = run(fixtures, "recast-free-reservoir-missing", 0, true);
        require(!noBattery.focalWin && count(noBattery, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) == 3
                        && count(noBattery, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 0,
                "a missing Reservoir should permit bounded draw, not a payoff claim: " + noBattery);
        System.out.println("PASS recast-free-reservoir-missing");

        var switched = run(fixtures, "coordinator-mana-execution-chain", 0, true);
        require(switched.verifiedActions != null, "expected native payoff evidence: " + switched);
        var verified = switched.verifiedActions.stream().map(PilotProgress.PilotAction::decision)
                .filter(d -> d.kind() == ComboPilot.Kind.LOOP_PAYOFF_RESOLVED).toList();
        require(verified.stream().map(ComboPilot.Decision::planId).toList()
                        .equals(List.of("fixture:alternate-mana-draw", "fixture:alternate-mana-damage"))
                        && switched.librarySize == 7 && switched.focalWin,
                "one recipe's attempt must not lock out another legal payoff in the same main phase: " + switched);
        System.out.println("PASS coordinator-mana-execution-chain");
    }

    private static void runTutorCases(Path fixtures) throws Exception {
        for (String scenario : List.of("tutor-for-oracle", "tutor-for-consultation")) {
            String choice = scenario.equals("tutor-for-oracle") ? ORACLE : CONSULTATION;
            Position result = run(fixtures, scenario, 0, true);
            var expected = new ArrayList<>(tutorTrace(ORACLE_PLAN, choice));
            expected.addAll(ORACLE_WIN);
            require(result.decisions.equals(expected)
                            && result.oracleWin && result.librarySize == 0 && result.exiledCards == 7,
                    scenario + " did not find the missing piece and win: " + result);
            System.out.println("PASS " + scenario);
        }

        Position setup = run(fixtures, "tutor-for-later", 0, true);
        require(setup.decisions.equals(tutorTrace(ORACLE_PLAN, ORACLE))
                        && setup.hand.contains(OracleConsultationPilot.ORACLE)
                        && setup.hand.contains(OracleConsultationPilot.CONSULTATION)
                        && setup.librarySize == 7 && !setup.oracleWin,
                "the tutor must assemble the pieces even without mana to win right now: " + setup);
        System.out.println("PASS tutor-for-later");

        Position complete = run(fixtures, "tutor-both-pieces", 0, true);
        require(complete.decisions.equals(ORACLE_WIN)
                        && complete.oracleWin && complete.hand.contains("Demonic Tutor"),
                "the pilot must not use a tutor when the pieces are already in hand: " + complete);
        System.out.println("PASS tutor-both-pieces");

        for (String scenario : List.of("tutor-neither-piece", "tutor-no-search", "tutor-unpayable",
                "tutor-wrong-phase", "tutor-short-library")) {
            Position result = run(fixtures, scenario, 0, true);
            require(result.decisions.isEmpty() && !result.oracleWin,
                    scenario + " must not force a tutor or combo: " + result);
            System.out.println("PASS " + scenario);
        }

        Position restricted = run(fixtures, "tutor-restricted-search", 0, true);
        require(restricted.decisions.equals(List.of(decision(ORACLE_PLAN, OFFER_TUTOR, ComboPilot.TUTOR)))
                        && !restricted.oracleWin
                        && restricted.librarySize == 8
                        && restricted.library.contains(OracleConsultationPilot.ORACLE)
                        && !restricted.hand.contains(OracleConsultationPilot.ORACLE),
                "Aven Mindcensor must hide the target while stock AI makes a legal choice: " + restricted);
        System.out.println("PASS tutor-restricted-search");
    }

    private static void runPainterCases(Path fixtures) throws Exception {
        require(ComboPilot.plansFor(Set.of(ORACLE, GRINDSTONE), "Black Lotus").isEmpty(),
                "partial recipes must not be enabled");
        var threePiece = new ComboPlan("fixture-only", List.of(new ComboPlan.Piece("first", true),
                new ComboPlan.Piece("second", false), new ComboPlan.Piece("third", false)));
        require("third".equals(threePiece.missingPiece(Set.of("second"), Set.of("first")))
                        && threePiece.missingPiece(Set.of("second"), Set.of()) == null
                        && threePiece.missingPiece(Set.of("second", "third"), Set.of("first")) == null,
                "assembly must support a declared third piece and respect its required zone");
        System.out.println("PASS explicit plan eligibility and three-piece assembly");

        Position painter = run(fixtures, "tutor-painter", 0, true);
        var expected = new ArrayList<>(tutorTrace(PAINTER_PLAN, PAINTER));
        expected.add(decision(PAINTER_PLAN, OFFER_ACTION, PAINTER));
        expected.add(decision(PAINTER_PLAN, OFFER_ACTION, GRINDSTONE));
        require(painter.decisions.equals(expected) && painter.battlefield.containsAll(List.of(PAINTER, GRINDSTONE))
                        && painter.opponentLibraries.equals(List.of(0, 4, 4)) && !painter.oracleWin,
                "the shared tutor must assemble Painter and mill only its target: " + painter);
        System.out.println("PASS tutor-painter");

        Position priority = run(fixtures, "tutor-competing-combos", 0, true);
        require(priority.decisions.equals(tutorTrace(ORACLE_PLAN, CONSULTATION))
                        && priority.hand.contains(CONSULTATION) && priority.library.contains(PAINTER),
                "competing combos must follow the explicit priority order: " + priority);
        System.out.println("PASS tutor-competing-combos");

        Position targeting = run(fixtures, "painter-protected-opponent", 0, true);
        require(targeting.decisions.equals(List.of(decision(PAINTER_PLAN, OFFER_ACTION, GRINDSTONE)))
                        && targeting.opponentLibraries.equals(List.of(4, 0, 4)),
                "a ready line must precede tutoring and skip the protected player: " + targeting);
        System.out.println("PASS painter-protected-opponent");

        Position suppressed = run(fixtures, "painter-suppressed", 0, true);
        require(suppressed.decisions.isEmpty(),
                "Painter without its color effect must not trigger the combo hook: " + suppressed);
        System.out.println("PASS painter-suppressed");
    }

    private static ComboPilot.Decision decision(ComboPlan plan, ComboPilot.Kind kind, String card) {
        return new ComboPilot.Decision(plan.id(), kind, card);
    }

    private static void runManaCases(Path fixtures) throws Exception {
        var empty = new ManaBudget(List.of(0, 0, 0, 0, 0, 0));
        var fourColorless = ManaBudget.produced("C C C C");
        var untap = ManaBudget.Price.of(ManaCost.THREE);
        var cap = ManaLoopPilot.projectSteps(empty, fourColorless, untap, ManaBudget.Price.of(ManaCost.get(16)));
        require(cap.size() == 26 && cap.get(25).action() == ManaLoopPilot.Action.PAYOFF,
                "the cap must allow exactly twelve cycles and a final tap and payoff");
        require(ManaLoopPilot.projectSteps(empty, fourColorless, untap, ManaBudget.Price.of(ManaCost.get(17))).isEmpty(),
                "a payoff beyond the cap must not start a partial plan");
        System.out.println("PASS mana projection cycle cap");

        for (String scenario : List.of("mana-basalt", "mana-freed", "mana-pemmin", "mana-mixed",
                "mana-repeat", "mana-basalt-neutral", "mana-grim-neutral", "mana-wrong-color",
                "mana-wrong-attachment", "mana-sick", "mana-taxed", "mana-interrupted",
                "mana-protected", "mana-prevented-damage", "mana-already-payable", "mana-wrong-phase",
                "mana-counter-cast", "mana-counter-charge", "mana-counter-disrupted",
                "mana-counter-aura", "mana-counter-forty", "mana-counter-over-cap", "mana-counter-no-receive",
                "mana-discount-artifact", "mana-discount-land", "mana-discount-not-land",
                "mana-discount-counter-cast", "mana-counter-irrelevant-reducer", "mana-activation-irrelevant-tax",
                "mana-counter-thorn", "mana-counter-flat-tax", "mana-counter-cast-taxed",
                "mana-counter-untap-unpayable", "starting-toph")) {
            var data = new Properties();
            read(fixtures.resolve(scenario + ".properties"), data);
            Position result = run(fixtures, scenario, 0, true);
            var expected = expectedLoop(data);
            var loop = result.decisions.stream().filter(d -> d.kind().name().startsWith("LOOP_")).toList();
            require(loop.stream().map(d -> d.kind().name()).toList().equals(expected)
                            && loop.stream().allMatch(d -> d.planId().equals(data.getProperty("manaRecipe"))),
                    scenario + " unexpected mana-loop trace: " + result);
            if (data.containsKey("expectedDraws")) {
                int draws = Integer.parseInt(data.getProperty("expectedDraws"));
                require(result.librarySize == 8 - draws, scenario + " unexpected draws: " + result);
            }
            if (data.containsKey("expectedEliminations")) {
                int eliminated = Integer.parseInt(data.getProperty("expectedEliminations"));
                require(result.eliminatedSeats.size() == eliminated,
                        scenario + " unexpected eliminated seats: " + result);
            }
            if (data.containsKey("expectedEliminatedSeat")) {
                require(result.eliminatedSeats.equals(List.of(Integer.parseInt(data.getProperty("expectedEliminatedSeat")))),
                        scenario + " did not skip the protected opponent: " + result);
            }
            if (data.containsKey("fundingRejection")) {
                requireSetup(result, data.getProperty("manaRecipe"), ComboSetup.Stage.FUND,
                        ComboSetup.Status.valueOf(data.getProperty("fundingRejection")), data.getProperty("fundingCard"));
            }
            System.out.println("PASS " + scenario);
        }
    }

    private static List<String> expectedLoop(Properties data) {
        var phases = new ArrayList<String>();
        if (data.containsKey("expectedCompleteCycles")) {
            for (int i = 0; i < Integer.parseInt(data.getProperty("expectedCompleteCycles")); i++) {
                phases.add("TAP");
                phases.add("UNTAP");
            }
        }
        phases.addAll(Arrays.asList(data.getProperty("expectedLoop", "").split(";")));
        if (data.containsKey("expectedShotsBeforeLethal")) {
            for (int i = 0; i < Integer.parseInt(data.getProperty("expectedShotsBeforeLethal")); i++) phases.add("SHOT");
            phases.add("PAYOFF");
        }
        return phases.stream()
                .filter(s -> !s.isEmpty()).flatMap(s -> s.equals("PAYOFF") && !data.containsKey("preventedPayoff")
                        ? java.util.stream.Stream.of("LOOP_PAYOFF", "LOOP_PAYOFF_RESOLVED")
                        : java.util.stream.Stream.of(s.equals("SHOT") ? "LOOP_PAYOFF" : "LOOP_" + s)).toList();
    }

    private static void runAssemblyCases(Path fixtures) throws Exception {
        for (String scenario : List.of("assembly-basalt", "assembly-aura", "assembly-freed", "assembly-tutor",
                "assembly-pre-untap", "assembly-illegal-aura", "assembly-no-tutor",
                "assembly-unpayable", "assembly-rule-of-law", "assembly-restricted-tutor")) {
            var data = new Properties();
            read(fixtures.resolve(scenario + ".properties"), data);
            Position result = run(fixtures, scenario, 0, true);
            var deploymentCards = Arrays.stream(data.getProperty("expectedDeployment", "").split(";"))
                    .filter(s -> !s.isEmpty()).toList();
            var expected = new ArrayList<ComboPilot.Decision>();
            String recipe = data.getProperty("manaRecipe");
            if (data.containsKey("expectedTutor")) {
                expected.add(new ComboPilot.Decision(recipe, OFFER_TUTOR, ComboPilot.TUTOR));
                if (!data.getProperty("expectedTutor").isEmpty()) {
                    expected.add(new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, data.getProperty("expectedTutor")));
                }
            }
            for (String name : deploymentCards) {
                expected.add(new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_DEPLOY, name));
                expected.add(new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED, name));
            }
            List<String> loop = expectedLoop(data);
            require(result.decisions.size() == expected.size() + loop.size()
                            && result.decisions.subList(0, expected.size()).equals(expected)
                            && result.decisions.subList(expected.size(), result.decisions.size()).stream()
                            .map(d -> d.kind().name()).toList().equals(loop)
                            && result.decisions.stream().allMatch(d -> d.planId().equals(recipe)),
                    scenario + " unexpected assembly trace: " + result);
            require(result.battlefield.containsAll(deploymentCards), scenario + " deployment didn't stick: " + result);
            if (scenario.equals("assembly-tutor")) {
                requireSetup(result, recipe, ComboSetup.Stage.TUTOR, ComboSetup.Status.TARGET_SELECTED, "Staff of Domination");
                requireSetup(result, recipe, ComboSetup.Stage.DEPLOY, ComboSetup.Status.OFFERED, "Staff of Domination");
            } else if (scenario.equals("assembly-restricted-tutor")) {
                requireSetup(result, recipe, ComboSetup.Stage.TUTOR, ComboSetup.Status.TARGET_UNAVAILABLE, "Staff of Domination");
            }
            if (data.containsKey("expectedAttached")) {
                require(result.attachments.contains(data.getProperty("expectedAttached")),
                        scenario + " wrong attachment: " + result);
            }
            if (data.containsKey("expectedLibrarySize")) {
                require(result.librarySize == Integer.parseInt(data.getProperty("expectedLibrarySize")),
                        scenario + " unexpected library size: " + result);
            }
            System.out.println("PASS " + scenario);
        }
    }

    private static void runEngineFirstCases(Path fixtures) throws Exception {
        String recipe = "fixture:discount-ballista";
        String monolith = "Basalt Monolith";
        String gadgeteer = "Forensic Gadgeteer";
        String ballista = "Walking Ballista";
        var offer = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_TUTOR, ComboPilot.TUTOR);

        var producer = run(fixtures, "assembly-engine-from-producer", 0, true);
        require(producer.decisions.equals(List.of(offer, new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, gadgeteer)))
                        && producer.hand.contains(gadgeteer) && producer.library.contains(ballista),
                "Monolith alone must tutor for Gadgeteer rather than Ballista: " + producer);
        requireSetup(producer, recipe, ComboSetup.Stage.TUTOR, ComboSetup.Status.ENGINE_TARGET_SELECTED, gadgeteer);
        System.out.println("PASS assembly-engine-from-producer");

        var reducer = run(fixtures, "assembly-engine-from-reducer", 0, true);
        // Casting Monolith can make a Clue that draws Ballista after the tutor shuffles.
        var assembly = reducer.decisions.stream().filter(d -> switch (d.kind()) {
            case LOOP_ENGINE_TUTOR, SELECT_TUTOR_TARGET, LOOP_ENGINE_DEPLOY, LOOP_DEPLOY_RESOLVED -> true;
            default -> false;
        }).toList();
        require(assembly.equals(List.of(offer, new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, monolith),
                        new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_DEPLOY, monolith),
                        new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED, monolith)))
                        && reducer.battlefield.containsAll(List.of(monolith, gadgeteer)),
                "Gadgeteer alone must tutor for and deploy Monolith rather than search for Ballista: " + reducer);
        System.out.println("PASS assembly-engine-from-reducer");

        var castReducer = run(fixtures, "assembly-engine-deploy-reducer", 0, true);
        require(castReducer.battlefield.contains(gadgeteer) && castReducer.decisions.equals(List.of(
                        new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_DEPLOY, gadgeteer),
                        new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED, gadgeteer))),
                "a castable reducer can advance setup without a producer or payoff: " + castReducer);
        System.out.println("PASS assembly-engine-deploy-reducer");

        var unpayable = run(fixtures, "assembly-engine-unpayable-tutor", 0, true);
        require(unpayable.decisions.isEmpty() && unpayable.hand.contains(ComboPilot.TUTOR),
                "an eligible engine target must not bypass the tutor's black mana cost: " + unpayable);
        requireSetup(unpayable, recipe, ComboSetup.Stage.TUTOR, ComboSetup.Status.NO_LEGAL_ACTION, gadgeteer);
        System.out.println("PASS assembly-engine-unpayable-tutor");

        var multiple = run(fixtures, "assembly-engine-multiple-supports", 0, true);
        require(multiple.decisions.equals(List.of(
                        new ComboPilot.Decision("fixture:discount-land", ComboPilot.Kind.LOOP_ENGINE_TUTOR, ComboPilot.TUTOR),
                        new ComboPilot.Decision("fixture:discount-land", SELECT_TUTOR_TARGET, "Blossoming Tortoise")))
                        && multiple.hand.contains("Blossoming Tortoise")
                        && multiple.library.containsAll(List.of("Toph, the First Metalbender", "Staff of Domination")),
                "an anchored engine can find one of two missing supports before its payoff: " + multiple);
        requireSetup(multiple, "fixture:discount-land", ComboSetup.Stage.TUTOR,
                ComboSetup.Status.ENGINE_TARGET_SELECTED, "Blossoming Tortoise");
        System.out.println("PASS assembly-engine-multiple-supports");

        var reviewed = run(fixtures, "assembly-engine-reviewed-tutor", 0, true);
        require(reviewed.decisions.equals(tutorTrace(ORACLE_PLAN, CONSULTATION))
                        && reviewed.hand.contains(CONSULTATION) && reviewed.library.contains(gadgeteer),
                "a ready reviewed tutor must beat an early engine search: " + reviewed);
        System.out.println("PASS assembly-engine-reviewed-tutor");
    }

    private static void runManaTutorCases(Path fixtures) throws Exception {
        String recipe = "fixture:discount-ballista";
        String monolith = "Basalt Monolith";
        String gadgeteer = "Forensic Gadgeteer";
        var fabricate = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_TUTOR, "Fabricate");
        var worldly = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_TUTOR, "Worldly Tutor");

        var artifact = run(fixtures, "assembly-engine-fabricate", 0, true);
        require(artifact.decisions.equals(List.of(fabricate, new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, monolith)))
                        && artifact.hand.contains(monolith) && !artifact.library.contains(monolith),
                "Fabricate must choose the missing artifact over other artifacts and put it into hand: " + artifact);
        System.out.println("PASS assembly-engine-fabricate");

        var creature = run(fixtures, "assembly-engine-worldly", 0, true);
        require(creature.decisions.equals(List.of(worldly, new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, gadgeteer)))
                        && creature.library.get(0).equals(gadgeteer) && !creature.hand.contains(gadgeteer),
                "Worldly Tutor must put the missing creature on top, not into hand: " + creature);
        System.out.println("PASS assembly-engine-worldly");

        var enchantment = run(fixtures, "assembly-fabricate-wrong-type", 0, true);
        require(enchantment.decisions.isEmpty(), "Fabricate must not offer to find a nonartifact Aura: " + enchantment);
        requireSetup(enchantment, "fixture:pemmin", ComboSetup.Stage.TUTOR,
                ComboSetup.Status.NO_LEGAL_ACTION, "Pemmin's Aura");
        System.out.println("PASS assembly-fabricate-wrong-type");

        var noncreature = run(fixtures, "assembly-worldly-wrong-type", 0, true);
        require(noncreature.decisions.isEmpty(), "Worldly Tutor must not offer to find a noncreature artifact: " + noncreature);
        requireSetup(noncreature, recipe, ComboSetup.Stage.TUTOR, ComboSetup.Status.NO_LEGAL_ACTION, monolith);
        System.out.println("PASS assembly-worldly-wrong-type");

        var restricted = run(fixtures, "assembly-fabricate-restricted", 0, true);
        require(restricted.decisions.equals(List.of(fabricate)) && restricted.library.contains(monolith),
                "Fabricate must not select Monolith when Forge excludes it from the search: " + restricted);
        requireSetup(restricted, recipe, ComboSetup.Stage.TUTOR, ComboSetup.Status.TARGET_UNAVAILABLE, monolith);
        System.out.println("PASS assembly-fabricate-restricted");
    }

    private static void runManaSeedCases(Path fixtures) throws Exception {
        String recipe = "fixture:discount-ballista";
        String monolith = "Basalt Monolith";
        String gadgeteer = "Forensic Gadgeteer";
        var demonic = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_SEED_TUTOR, ComboPilot.TUTOR);

        var artifact = run(fixtures, "assembly-seed-fabricate", 0, true);
        require(artifact.decisions.equals(List.of(new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_SEED_TUTOR, "Fabricate"),
                        new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, monolith))) && artifact.hand.contains(monolith),
                "Fabricate must seed the producer over the artifact payoff: " + artifact);
        requireSetup(artifact, recipe, ComboSetup.Stage.TUTOR, ComboSetup.Status.ENGINE_SEED_TARGET_SELECTED, monolith);
        System.out.println("PASS assembly-seed-fabricate");

        var creature = run(fixtures, "assembly-seed-worldly", 0, true);
        require(creature.decisions.equals(List.of(new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_ENGINE_SEED_TUTOR, "Worldly Tutor"),
                        new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, gadgeteer))) && creature.library.get(0).equals(gadgeteer),
                "Worldly Tutor must seed a creature support when it can't find the producer: " + creature);
        System.out.println("PASS assembly-seed-worldly");

        var restricted = run(fixtures, "assembly-seed-restricted", 0, true);
        require(restricted.decisions.equals(List.of(demonic, new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, gadgeteer)))
                        && restricted.hand.contains(gadgeteer) && restricted.library.contains(monolith),
                "a restricted search must take an offered seed rather than the unavailable producer: " + restricted);
        System.out.println("PASS assembly-seed-restricted");

        var payoff = run(fixtures, "assembly-engine-payoff-only", 0, true);
        require(payoff.decisions.equals(List.of(demonic, new ComboPilot.Decision(recipe, SELECT_TUTOR_TARGET, monolith)))
                        && payoff.hand.containsAll(List.of(monolith, "Walking Ballista")),
                "a payoff in hand must not be cast or prevent seeding the engine: " + payoff);
        System.out.println("PASS assembly-engine-payoff-only");

        var illegal = run(fixtures, "assembly-seed-no-legal-target", 0, true);
        require(illegal.decisions.isEmpty(), "a tutor that can only find the payoff must stay stock: " + illegal);
        requireSetup(illegal, "fixture:pemmin", ComboSetup.Stage.TUTOR,
                ComboSetup.Status.NO_LEGAL_ACTION, "Faeburrow Elder");
        System.out.println("PASS assembly-seed-no-legal-target");

        var finish = run(fixtures, "assembly-seed-finish-priority", 0, true);
        require(finish.decisions.equals(List.of(new ComboPilot.Decision("fixture:pemmin", OFFER_TUTOR, ComboPilot.TUTOR),
                        new ComboPilot.Decision("fixture:pemmin", SELECT_TUTOR_TARGET, "Pemmin's Aura")))
                        && finish.hand.contains("Pemmin's Aura") && finish.library.contains(monolith),
                "a later recipe that can finish must beat a first-piece search: " + finish);
        System.out.println("PASS assembly-seed-finish-priority");
    }

    private static void runManaRetentionCases(Path fixtures) throws Exception {
        String gadgeteer = "Forensic Gadgeteer";
        String monolith = "Basalt Monolith";
        String replacement = "Colossal Dreadmaw";
        var stock = run(fixtures, "assembly-retain-edict", 0, false);
        require(stock.graveyard.contains(gadgeteer) && stock.battlefield.contains(replacement),
                "the stock player must lose the reducer in the reference position: " + stock);

        var retained = run(fixtures, "assembly-retain-edict", 0, true);
        require(retained.battlefield.containsAll(List.of(gadgeteer, monolith)) && retained.graveyard.contains(replacement)
                        && retained.decisions.equals(List.of(new ComboPilot.Decision("fixture:discount-ballista",
                                ComboPilot.Kind.PLAN_RETAIN_SACRIFICE, gadgeteer))),
                "the pilot must satisfy the edict without breaking the engine: " + retained);
        System.out.println("PASS assembly-retain-edict");

        var forced = run(fixtures, "assembly-retain-forced", 0, true);
        require(forced.decisions.isEmpty() && forced.graveyard.contains(gadgeteer) && forced.battlefield.contains(monolith)
                        && forced.engineExits != null && forced.engineExits.stream().anyMatch(exit -> exit.card().equals(gadgeteer)
                                && exit.to() == ZoneType.Graveyard && "Diabolic Edict".equals(exit.resolvingCard())),
                "a forced loss must still move Gadgeteer and identify the resolving spell: " + forced);
        System.out.println("PASS assembly-retain-forced");

        var hold = new ComboPilot.Decision("fixture:discount-ballista", ComboPilot.Kind.PLAN_RETAIN_ATTACK, gadgeteer);
        var contested = run(fixtures, "assembly-retain-contested-attack", 0, true);
        require(contested.decisions.contains(hold) && contested.battlefield.contains(gadgeteer)
                        && contested.opponentLives.stream().mapToInt(Integer::intValue).sum() == 29,
                "keep the blockable reducer back but let the flier deal combat damage: " + contested);
        System.out.println("PASS assembly-retain-contested-attack");

        var open = run(fixtures, "assembly-retain-unblocked-attack", 0, true);
        require(!open.decisions.contains(hold) && open.opponentLives.stream().mapToInt(Integer::intValue).sum() == 27,
                "leave an unblocked attack by the reducer to stock: " + open);
        System.out.println("PASS assembly-retain-unblocked-attack");

        var forcedAttack = run(fixtures, "assembly-retain-required-attack", 0, true);
        require(!forcedAttack.decisions.contains(hold) && forcedAttack.graveyard.contains(gadgeteer)
                        && forcedAttack.engineExits != null && forcedAttack.engineExits.stream().anyMatch(exit ->
                                exit.card().equals(gadgeteer) && exit.phase() == PhaseType.COMBAT_DAMAGE),
                "obey a forced attack even if the reducer dies in combat: " + forcedAttack);
        System.out.println("PASS assembly-retain-required-attack");
    }

    private static void runPieceRetentionCases(Path fixtures) throws Exception {
        String ballista = "Walking Ballista";
        var held = run(fixtures, "retention-counter-payoff-in-hand", 0, true);
        require(held.hand.contains(ballista) && !held.battlefield.contains(ballista),
                "do not expose the counter payoff in an underfunded stock cast: " + held);
        System.out.println("PASS retention-counter-payoff-in-hand");

        var last = run(fixtures, "retention-counter-payoff-on-board", 0, true);
        require(last.battlefield.contains(ballista) && count(last, ComboPilot.Kind.PLAN_RETAIN_ACTION) > 0,
                "do not spend the payoff's last counter on an incidental target: " + last);
        System.out.println("PASS retention-counter-payoff-on-board");

        String giada = "Giada, Font of Hope";
        var trade = run(fixtures, "retention-persist-block", 0, true);
        require(trade.battlefield.contains(giada) && trade.focalLife == 1
                        && count(trade, ComboPilot.Kind.PLAN_RETAIN_BLOCK) == 1,
                "take nonlethal damage rather than trading a component in combat: " + trade);
        System.out.println("PASS retention-persist-block");
        var necessary = run(fixtures, "retention-persist-block-lethal", 0, true);
        require(necessary.graveyard.contains(giada) && necessary.focalLife == 2
                        && count(necessary, ComboPilot.Kind.PLAN_RETAIN_BLOCK) == 0
                        && necessary.engineExits != null && necessary.engineExits.stream().anyMatch(exit ->
                            exit.card().equals(giada) && exit.to() == ZoneType.Graveyard),
                "keep a necessary survival block and report the resulting persist-piece exit: " + necessary);
        System.out.println("PASS retention-persist-block-lethal");
        var forced = run(fixtures, "retention-persist-block-forced", 0, true);
        require(forced.graveyard.contains(giada) && forced.focalLife == 20
                        && count(forced, ComboPilot.Kind.PLAN_RETAIN_BLOCK) == 0,
                "Lure must still force Giada to block even when the attack is not lethal: " + forced);
        System.out.println("PASS retention-persist-block-forced");

        String top = "Sensei's Divining Top";
        var saved = run(fixtures, "retention-recast-save-top", 0, true);
        require(saved.library.get(0).equals(top) && count(saved, ComboPilot.Kind.RECAST_SAVE_TOP) == 1,
                "respond to real removal with the free-recast Top's native tuck: " + saved);
        System.out.println("PASS retention-recast-save-top");
        var tapped = run(fixtures, "retention-recast-tapped-top", 0, true);
        require(tapped.graveyard.contains(top) && count(tapped, ComboPilot.Kind.RECAST_SAVE_TOP) == 0
                        && tapped.engineExits != null && tapped.engineExits.stream().anyMatch(exit ->
                            exit.card().equals(top) && "Disenchant".equals(exit.resolvingCard())),
                "a tapped Top cannot respond; report the real recast-piece exit: " + tapped);
        System.out.println("PASS retention-recast-tapped-top");
    }

    private static void runManaRecoveryCases(Path fixtures) throws Exception {
        String recipe = "fixture:discount-ballista";
        String monolith = "Basalt Monolith";
        var recovered = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_RECOVERY_RESOLVED, monolith);
        var recast = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_RECOVERY_CAST, monolith);
        var deployed = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED, monolith);
        for (String scenario : List.of("assembly-recover-emry", "assembly-recover-silas")) {
            var result = run(fixtures, scenario, 0, true);
            require(result.decisions.containsAll(List.of(recast, deployed))
                            && result.battlefield.containsAll(List.of(monolith, "Forensic Gadgeteer"))
                            && !result.graveyard.contains(monolith),
                    scenario + " must really cast Monolith through Forge's permission: " + result);
            System.out.println("PASS " + scenario);
        }

        var witness = run(fixtures, "assembly-recover-witness", 0, true);
        require(witness.decisions.contains(recovered) && witness.hand.contains(monolith)
                        && witness.graveyard.contains("Sol Ring"),
                "Witness must return the actual engine piece to hand: " + witness);
        System.out.println("PASS assembly-recover-witness");

        var reducer = run(fixtures, "assembly-recover-gadgeteer-payoff", 0, true);
        String gadgeteer = "Forensic Gadgeteer";
        var reducerReturned = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_RECOVERY_RESOLVED, gadgeteer);
        var reducerDeployed = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_DEPLOY_RESOLVED, gadgeteer);
        var payoff = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED, "Walking Ballista");
        require(reducer.decisions.containsAll(List.of(reducerReturned, reducerDeployed, payoff))
                        && reducer.battlefield.containsAll(List.of(gadgeteer, monolith)) && !reducer.eliminatedSeats.isEmpty(),
                "Witness must recover Gadgeteer, enabling the engine to fund lethal Ballista damage: " + reducer);
        System.out.println("PASS assembly-recover-gadgeteer-payoff");

        var ruins = run(fixtures, "assembly-recover-ruins", 0, true);
        require(ruins.decisions.contains(recovered) && ruins.library.get(0).equals(monolith)
                        && !ruins.hand.contains(monolith) && ruins.graveyard.contains("Sol Ring"),
                "Academy Ruins must put Monolith on top rather than draw or deploy it: " + ruins);
        System.out.println("PASS assembly-recover-ruins");

        var upkeep = run(fixtures, "assembly-recover-ruins-upkeep", 0, true);
        var recoveredBeforeDraw = new ComboPilot.Decision(recipe, ComboPilot.Kind.LOOP_RECOVERY_UPKEEP_RESOLVED, monolith);
        require(upkeep.decisions.contains(recoveredBeforeDraw) && upkeep.hand.contains(monolith)
                        && !upkeep.library.contains(monolith) && upkeep.graveyard.contains("Sol Ring"),
                "Academy Ruins must recover Monolith in time for the draw that turn: " + upkeep);
        System.out.println("PASS assembly-recover-ruins-upkeep");

        var noBlue = run(fixtures, "assembly-recover-ruins-upkeep-unpayable", 0, true);
        require(noBlue.decisions.isEmpty() && noBlue.graveyard.contains(monolith) && noBlue.hand.contains("Forest"),
                "without blue mana the normal draw must still happen and Monolith must stay buried: " + noBlue);
        System.out.println("PASS assembly-recover-ruins-upkeep-unpayable");

        var fallback = run(fixtures, "assembly-recover-unpayable", 0, true);
        require(fallback.decisions.isEmpty() && fallback.graveyard.contains(monolith),
                "without blue mana the pilot must neither activate Ruins nor try to tutor for a buried card: " + fallback);
        System.out.println("PASS assembly-recover-unpayable");
    }

    private static List<ComboPilot.Decision> tutorTrace(ComboPlan plan, String selected) {
        return List.of(decision(plan, OFFER_TUTOR, ComboPilot.TUTOR), decision(plan, SELECT_TUTOR_TARGET, selected));
    }

    private static void runRecastCases(Path fixtures) throws Exception {
        for (String scenario : List.of("recast-forge", "recast-forge-cast-triggers", "recast-forge-triggered-draw",
                "recast-future", "recast-reconfigure",
                "recast-immortal-sun", "recast-mechanaut", "recast-countered", "recast-offer-only", "recast-no-return",
                "recast-not-permission", "recast-no-permission", "recast-tax",
                "recast-rule-of-law", "recast-short-library", "starting-jan", "starting-muad", "starting-vraska")) {
            var data = new Properties();
            read(fixtures.resolve(scenario + ".properties"), data);
            var result = run(fixtures, scenario, 0, true);
            var expected = Arrays.stream(data.getProperty("expectedRecast", "").split(";"))
                    .filter(s -> !s.isEmpty()).map(s -> "RECAST_" + s).toList();
            require(result.decisions.stream().map(d -> d.kind().name()).toList().equals(expected)
                            && result.decisions.stream().allMatch(d -> d.planId().equals(data.getProperty("recastRecipe"))),
                    scenario + " unexpected recast trace: " + result);
            if (data.containsKey("expectedLibrarySize")) {
                require(result.librarySize == Integer.parseInt(data.getProperty("expectedLibrarySize")),
                        scenario + " unexpected library size: " + result);
            }
            System.out.println("PASS " + scenario);
        }
    }

    private static void runLifeRecastCases(Path fixtures) throws Exception {
        var positive = run(fixtures, "recast-life-payoff", 0, true);
        require(positive.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.RECAST_CYCLE_RESOLVED).count() == 6
                        && positive.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.RECAST_PAYOFF_RESOLVED).count() == 1
                        && positive.eliminatedSeats.equals(List.of(2)) && !positive.oracleWin,
                "six native recasts must fund one resolved opponent elimination: " + positive);
        System.out.println("PASS recast-life-payoff");
        var pod = run(fixtures, "recast-life-pod", 0, true);
        require(pod.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.RECAST_CYCLE_RESOLVED).count() == 16
                        && pod.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.RECAST_PAYOFF_RESOLVED).count() == 3
                        && pod.eliminatedSeats.equals(List.of(2, 3, 4)) && pod.focalWin,
                "sixteen native recasts must fund a Forge-credited pod win: " + pod);
        System.out.println("PASS recast-life-pod");
        var assembly = run(fixtures, "recast-life-assembly", 0, true);
        require(assembly.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.RECAST_DEPLOY).count() == 3
                        && assembly.decisions.stream().filter(d -> d.kind() == ComboPilot.Kind.RECAST_PAYOFF_RESOLVED).count() == 3
                        && assembly.focalWin,
                "assemble the three cards from hand and finish with a native pod win: " + assembly);
        requireSetup(assembly, "fixture:life-payoff", ComboSetup.Stage.DEPLOY,
                ComboSetup.Status.OFFERED, "Aetherflux Reservoir");
        System.out.println("PASS recast-life-assembly");
        for (String scenario : List.of("recast-life-no-reserve", "recast-life-short-library", "recast-life-no-gain",
                "recast-life-no-lethal-target")) {
            var result = run(fixtures, scenario, 0, true);
            require(result.decisions.isEmpty() && result.eliminatedSeats.isEmpty(),
                    "no guided payment or activation when the line cannot reach its payoff: " + scenario + " " + result);
            System.out.println("PASS " + scenario);
        }
    }

    private static void runLifeRecastTutorCases(Path fixtures) throws Exception {
        var citadel = run(fixtures, "recast-life-tutor-for-citadel", 0, true);
        require(citadel.decisions.equals(lifeRecastTutorTrace("Grim Tutor", "Bolas's Citadel"))
                        && citadel.hand.contains("Bolas's Citadel") && !citadel.hand.contains("Aetherflux Reservoir")
                        && citadel.focalLife == 37,
                "with Top in hand, Grim Tutor must find Citadel and lose three life: " + citadel);
        System.out.println("PASS recast-life-tutor-for-citadel");

        var top = run(fixtures, "recast-life-tutor-for-top", 0, true);
        require(top.decisions.equals(lifeRecastTutorTrace("Demonic Tutor", "Sensei's Divining Top"))
                        && top.hand.contains("Sensei's Divining Top") && !top.hand.contains("Aetherflux Reservoir"),
                "with Citadel in hand, Demonic Tutor must find Top before Reservoir: " + top);
        System.out.println("PASS recast-life-tutor-for-top");

        var reservoirOnly = run(fixtures, "recast-life-tutor-reservoir-for-top", 0, true);
        require(reservoirOnly.decisions.equals(lifeRecastTutorTrace("Demonic Tutor", "Sensei's Divining Top"))
                        && reservoirOnly.hand.containsAll(List.of("Aetherflux Reservoir", "Sensei's Divining Top"))
                        && !reservoirOnly.hand.contains("Bolas's Citadel"),
                "with Reservoir alone, Demonic Tutor must find Top over Citadel: " + reservoirOnly);
        requireSetup(reservoirOnly, "fixture:life-payoff", ComboSetup.Stage.TUTOR,
                ComboSetup.Status.PARTIAL_TARGET_SELECTED, "Sensei's Divining Top");
        System.out.println("PASS recast-life-tutor-reservoir-for-top");

        var win = run(fixtures, "recast-life-tutor-to-win", 0, true);
        var trace = lifeRecastTutorTrace("Grim Tutor", "Aetherflux Reservoir");
        require(win.decisions.size() >= trace.size() && win.decisions.subList(0, trace.size()).equals(trace)
                        && count(win, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3 && win.focalWin,
                "tutor for the final piece and convert it into a Forge-credited pod win: " + win);
        System.out.println("PASS recast-life-tutor-to-win");

        for (String scenario : List.of("recast-life-tutor-low-life", "recast-life-tutor-no-anchor")) {
            var fallback = run(fixtures, scenario, 0, true);
            require(count(fallback, OFFER_TUTOR) == 0 && count(fallback, SELECT_TUTOR_TARGET) == 0,
                    "leave the tutor choice to stock without life headroom or a visible piece: " + fallback);
            if (scenario.equals("recast-life-tutor-no-anchor")) {
                requireSetup(fallback, "fixture:life-payoff", ComboSetup.Stage.TUTOR, ComboSetup.Status.NO_TARGET, null);
            }
            System.out.println("PASS " + scenario);
        }
    }

    private static List<ComboPilot.Decision> lifeRecastTutorTrace(String tutor, String target) {
        return List.of(new ComboPilot.Decision("fixture:life-payoff", OFFER_TUTOR, tutor),
                new ComboPilot.Decision("fixture:life-payoff", SELECT_TUTOR_TARGET, target));
    }

    private static void runLifeRecastRetentionCases(Path fixtures) throws Exception {
        String top = "Sensei's Divining Top";
        var stock = run(fixtures, "recast-life-hold-top", 0, false);
        require(stock.graveyard.contains(top) && !stock.focalWin,
                "stock tucks Top in response to its own look and Orb mills it on untap: " + stock);
        var hold = run(fixtures, "recast-life-hold-top", 0, true);
        require(count(hold, ComboPilot.Kind.PLAN_RETAIN_ACTION) > 0 && !hold.graveyard.contains(top)
                        && count(hold, ComboPilot.Kind.RECAST_CYCLE_RESOLVED) > 0
                        && count(hold, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3 && hold.focalWin,
                "hold Top through the end step and let Citadel complete the Forge-credited pod win: " + hold);
        System.out.println("PASS recast-life-hold-top");

        var removed = run(fixtures, "recast-life-save-top", 0, false);
        var save = run(fixtures, "recast-life-save-top", 0, true);
        require(removed.graveyard.contains(top) && count(save, ComboPilot.Kind.RECAST_SAVE_TOP) == 1
                        && !save.graveyard.contains(top) && !save.library.isEmpty() && save.library.get(0).equals(top),
                "preserve Top with its native ability in response to Disenchant: stock=" + removed + " custom=" + save);
        System.out.println("PASS recast-life-save-top");
    }

    private static void runLifeRecastCleanupCases(Path fixtures) throws Exception {
        String reservoir = "Aetherflux Reservoir";
        var stock = run(fixtures, "recast-life-keep-reservoir", 0, false);
        require(stock.graveyard.contains(reservoir) && !stock.focalWin,
                "stock discards Reservoir at cleanup with Top and Citadel on board: " + stock);
        var keep = run(fixtures, "recast-life-keep-reservoir", 0, true);
        require(keep.decisions.contains(new ComboPilot.Decision("fixture:life-payoff", ComboPilot.Kind.PLAN_RETAIN_DISCARD, reservoir))
                        && !keep.graveyard.contains(reservoir) && keep.battlefield.contains(reservoir)
                        && count(keep, ComboPilot.Kind.RECAST_PAYOFF_RESOLVED) == 3 && keep.focalWin,
                "keeping Reservoir through cleanup must allow the native pod win on the next turn: " + keep);
        System.out.println("PASS recast-life-keep-reservoir");

        var forced = run(fixtures, "recast-life-forced-cleanup", 0, true);
        var pieces = Set.of("Sensei's Divining Top", "Bolas's Citadel", reservoir);
        require(forced.hand.size() == 2 && pieces.containsAll(forced.hand)
                        && forced.graveyard.size() == 2 && forced.graveyard.contains("Runeclaw Bear")
                        && count(forced, ComboPilot.Kind.PLAN_RETAIN_DISCARD) == 1,
                "keep as many pieces as possible and still discard down to two: " + forced);
        System.out.println("PASS recast-life-forced-cleanup");
    }

    private static void runRecastTopSearchCases(Path fixtures) throws Exception {
        String sculptor = "Etherium Sculptor";
        var free = run(fixtures, "recast-free-top-finds-discount", 0, true);
        require(free.hand.contains(sculptor) && free.decisions.contains(new ComboPilot.Decision(
                        "fixture:future", ComboPilot.Kind.RECAST_TOP_ORDER, sculptor)),
                "draw the revealed discount for a free recast line at the next draw: " + free);
        System.out.println("PASS recast-free-top-finds-discount");

        var result = run(fixtures, "recast-life-top-finds-reservoir", 0, true);
        var reservoir = "Aetherflux Reservoir";
        var citadel = "Bolas's Citadel";
        var order = new ComboPilot.Decision("fixture:life-payoff", ComboPilot.Kind.RECAST_TOP_ORDER, reservoir);
        var search = lifeRecastTutorTrace("Grim Tutor", citadel);
        int prioritized = result.decisions.indexOf(order);
        int tutored = result.decisions.indexOf(search.get(0));
        require(result.battlefield.contains("Sensei's Divining Top") && result.hand.containsAll(List.of(reservoir, citadel))
                        && prioritized >= 0 && tutored > prioritized && result.decisions.contains(search.get(1))
                        && result.focalLife == 37,
                "draw the piece seen by Top and use Grim Tutor for the other, without tucking Top: " + result);
        System.out.println("PASS recast-life-top-finds-reservoir");
    }

    private static void runSacDrainCases(Path fixtures) throws Exception {
        var recipes = ManaLoopRecipe.loadFile(fixtures.resolve("sac-drain.tsv"));
        var core = Set.of("Yawgmoth, Thran Physician", "Hapatra, Vizier of Poisons", "Zulaport Cutthroat");
        var coverage = PilotMatch.recipeCoverage(1, core, Set.of(), recipes);
        require(coverage.eligibleWithFile() && coverage.matchingRecipes().equals(List.of("1385-2228-4279"))
                        && SacDrainLine.VERSION.equals(coverage.policy())
                        && !PilotMatch.recipeCoverage(2, Set.of("Yawgmoth, Thran Physician", "Zulaport Cutthroat"),
                                Set.of("Hapatra, Vizier of Poisons"), recipes).eligibleWithFile(),
                "match all sacrifice-drain pieces from the submitted mainboard only: " + coverage);
        System.out.println("PASS sac-drain-recipe-coverage");
        var assembly = run(fixtures, "sac-drain-assembly", 0, true);
        require(count(assembly, ComboPilot.Kind.SAC_DRAIN_DEPLOY) == 3
                        && count(assembly, ComboPilot.Kind.SAC_DRAIN_OFFER) == 3
                        && count(assembly, ComboPilot.Kind.SAC_DRAIN_RESOLVED) == 3
                        && count(assembly, ComboPilot.Kind.SAC_DRAIN_CYCLE_RESOLVED) == 2
                        && assembly.focalWin && assembly.eliminatedSeats.equals(List.of(2, 3, 4)),
                "assemble from hand, replace sacrificed fodder, and win via native drain: " + assembly);
        System.out.println("PASS sac-drain-assembly");
        for (String scenario : List.of("sac-drain-hapatra", "sac-drain-nest", "sac-drain-defenses", "sac-drain-bastion",
                "sac-drain-bastion-nest", "sac-drain-bastion-defenses", "sac-drain-auntie")) {
            var bounded = run(fixtures, scenario, 2, true);
            var opponentLives = scenario.equals("sac-drain-auntie") ? List.of(38, 38, 36) : List.of(38, 38, 38);
            require(count(bounded, ComboPilot.Kind.SAC_DRAIN_OFFER) == 2
                            && count(bounded, ComboPilot.Kind.SAC_DRAIN_RESOLVED) == 2
                            && count(bounded, ComboPilot.Kind.SAC_DRAIN_CYCLE_RESOLVED) == 2
                            && bounded.librarySize == 1 && bounded.focalLife == 40
                            && bounded.opponentLives.equals(opponentLives) && !bounded.focalWin,
                    "replace the fodder twice and stop with one card left: " + scenario + " " + bounded);
            System.out.println("PASS " + scenario);
        }
        var noMoreTargets = run(fixtures, "sac-drain-target-spent", 0, true);
        require(count(noMoreTargets, ComboPilot.Kind.SAC_DRAIN_OFFER) == 1
                        && count(noMoreTargets, ComboPilot.Kind.SAC_DRAIN_CYCLE_RESOLVED) == 1
                        && noMoreTargets.battlefield.contains("Snake Token"),
                "stop with a surviving replacement token when no more legal counter targets exist: " + noMoreTargets);
        System.out.println("PASS sac-drain-target-spent");
        var disrupted = run(fixtures, "sac-drain-disrupted", 1, true);
        require(count(disrupted, ComboPilot.Kind.SAC_DRAIN_OFFER) == 1
                        && count(disrupted, ComboPilot.Kind.SAC_DRAIN_RESOLVED) == 1
                        && count(disrupted, ComboPilot.Kind.SAC_DRAIN_CYCLE_RESOLVED) == 0
                        && disrupted.librarySize == 3 && !disrupted.focalWin,
                "drain from the death, but do not claim a draw or repeat when the target is removed: " + disrupted);
        System.out.println("PASS sac-drain-disrupted");
        for (String scenario : List.of("sac-drain-no-fodder", "sac-drain-illegal-target", "sac-drain-no-life",
                "sac-drain-no-gain", "sac-drain-graveyard-replacement")) {
            var blocked = run(fixtures, scenario, 0, true);
            require(blocked.decisions.isEmpty(), "do not guide a blocked cycle: " + scenario + " " + blocked);
            System.out.println("PASS " + scenario);
        }
    }

    private static void runNativePayoffCases(Path fixtures) throws Exception {
        for (String scenario : List.of("native-life-feedback", "native-copy-drain", "native-draw-damage", "native-treasure-win")) {
            var result = run(fixtures, scenario, 0, true);
            require(count(result, ComboPilot.Kind.NATIVE_OFFER) == 1 && result.focalWin,
                    "native triggers must produce a Forge win: " + scenario + " " + result);
            System.out.println("PASS " + scenario);
        }
        var extraTurns = run(fixtures, "native-counter-turn", 0, true);
        require(count(extraTurns, ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED) >= 2 && !extraTurns.focalWin,
                "begin-combat counters must fund two successive extra turns: " + extraTurns);
        System.out.println("PASS native-counter-turn");
        for (String scenario : List.of("native-staff-defenders", "native-staff-elves")) {
            var mana = run(fixtures, scenario, 0, true);
            require(count(mana, ComboPilot.Kind.NATIVE_PROGRESS) == 2
                            && count(mana, ComboPilot.Kind.LOOP_PAYOFF_RESOLVED) == 1 && mana.librarySize == 7,
                    "resolve two net-positive Staff cycles, then draw: " + scenario + " " + mana);
            System.out.println("PASS " + scenario);
        }
        for (String scenario : List.of("native-blink-mana", "native-flicker-mana")) {
            var mana = run(fixtures, scenario, 0, true);
            require(count(mana, ComboPilot.Kind.NATIVE_PROGRESS) == 2 && count(mana, ComboPilot.Kind.NATIVE_OFFER) == 2,
                    "demonstrate net mana and return all pieces twice: " + scenario + " " + mana);
            System.out.println("PASS " + scenario);
        }
        var upkeep = run(fixtures, "native-upkeep-recur", 0, true);
        require(count(upkeep, ComboPilot.Kind.NATIVE_PROGRESS) >= 2
                        && upkeep.battlefield.contains("Second Chance"),
                "native upkeep, paid graveyard return, and land replay must repeat across extra turns: " + upkeep);
        System.out.println("PASS native-upkeep-recur");
        var grave = run(fixtures, "native-grave-drain", 0, true);
        require(count(grave, ComboPilot.Kind.NATIVE_DEPLOY) == 3
                        && count(grave, ComboPilot.Kind.NATIVE_PROGRESS) == 2 && grave.focalWin,
                "spend the generated Treasure to legally recast Gravecrawler, then drain the pod: " + grave);
        System.out.println("PASS native-grave-drain");
        var clock = run(fixtures, "native-tap-treasure", 0, true);
        require(count(clock, ComboPilot.Kind.NATIVE_DEPLOY) == 2 && count(clock, ComboPilot.Kind.NATIVE_PROGRESS) == 5,
                "tap the artifact Dwarf, create a native Treasure, and untap the Dwarf five times: " + clock);
        System.out.println("PASS native-tap-treasure");
        var combat = run(fixtures, "native-combat-mana", 0, true);
        require(count(combat, ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED) >= 2 && combat.focalWin,
                "successful Sword hits must fund repeated postcombat Assaults and native lethal combat: " + combat);
        System.out.println("PASS native-combat-mana");
        var rats = run(fixtures, "native-ripple-combat", 0, true);
        require(count(rats, ComboPilot.Kind.NATIVE_PROGRESS) >= 2
                        && count(rats, ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED) > 0,
                "resolve revealed Ripple casts, then deal real Rat combat damage with Ashcoat's pump: " + rats);
        System.out.println("PASS native-ripple-combat");
        var clones = run(fixtures, "native-clone-damage", 0, true);
        require(count(clones, ComboPilot.Kind.NATIVE_DEPLOY) == 1 && count(clones, ComboPilot.Kind.NATIVE_OFFER) == 1
                        && count(clones, ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED) == 2,
                "both original and copy deal tripled native damage without steering random opponents: " + clones);
        System.out.println("PASS native-clone-damage");
        var twin = run(fixtures, "native-token-combat", 0, true);
        require(count(twin, ComboPilot.Kind.NATIVE_DEPLOY) == 1 && count(twin, ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED) >= 2
                        && twin.focalWin, "repeat the Twin and exert cycle into lethal native combat: " + twin);
        System.out.println("PASS native-token-combat");
        var cadets = run(fixtures, "native-token-mana", 0, true);
        require(count(cadets, ComboPilot.Kind.NATIVE_PROGRESS) >= 2
                        && count(cadets, ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED) >= 3 && cadets.focalWin,
                "reinvest Echoes mana in hasty Cadets, then resolve lethal native attack triggers: " + cadets);
        System.out.println("PASS native-token-mana");
        var protection = run(fixtures, "native-land-replay", 0, true);
        require(count(protection, ComboPilot.Kind.NATIVE_PROGRESS) == 2
                        && protection.focalLife == 40 && protection.battlefield.contains("Glacial Chasm"),
                "sacrifice and replay Chasm on consecutive turns without paying life: " + protection);
        System.out.println("PASS native-land-replay");
        var storm = run(fixtures, "native-escape-storm", 0, true);
        require(count(storm, ComboPilot.Kind.NATIVE_PROGRESS) >= 4
                        && storm.exiledCards >= 6 && storm.librarySize < 25
                        && storm.opponentLibraries.stream().anyMatch(size -> size == 0),
                "escape the Petal, refill with self-mill, and empty an opposing library: " + storm);
        System.out.println("PASS native-escape-storm");
        var evolve = run(fixtures, "native-evolve-drain", 0, true);
        require(count(evolve, ComboPilot.Kind.SAC_DRAIN_OFFER) == 4
                        && count(evolve, ComboPilot.Kind.NATIVE_PROGRESS) == 3
                        && count(evolve, ComboPilot.Kind.SAC_DRAIN_RESOLVED) == 4 && evolve.focalWin,
                "respond to evolve and the waiting Squirrel triggers, then drain the pod: " + evolve);
        System.out.println("PASS native-evolve-drain");
        for (String scenario : List.of("native-etb-persist", "native-etb-blink")) {
            var etb = run(fixtures, scenario, 0, true);
            require(count(etb, ComboPilot.Kind.NATIVE_PROGRESS) >= 2 && !etb.focalWin,
                    "repeat the exact native return sequence without inventing a win: " + scenario + " " + etb);
            System.out.println("PASS " + scenario);
        }
        for (String scenario : List.of("native-copy-twinflame", "native-copy-flicker", "native-copy-epiphany")) {
            var copy = run(fixtures, scenario, 0, true);
            require(count(copy, ComboPilot.Kind.NATIVE_OFFER) == 2 && count(copy, ComboPilot.Kind.NATIVE_PROGRESS) >= 3,
                    "respond to the starter and resolve three or more legal copies: " + scenario + " " + copy);
            if (scenario.equals("native-copy-twinflame")) {
                require(copy.focalWin && copy.eliminatedSeats.size() == 3,
                        "convert hasty spell-copy tokens into a native combat win: " + copy);
            }
            System.out.println("PASS " + scenario);
        }
        var station = run(fixtures, "native-persist-damage", 0, true);
        require(count(station, ComboPilot.Kind.PERSIST_DEPLOY) == 2
                        && count(station, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 6
                        && count(station, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 5 && station.focalWin,
                "return the Angel, untap Station, and resolve lethal native damage: " + station);
        System.out.println("PASS native-persist-damage");
        var broken = run(fixtures, "native-persist-damage-disrupted", 0, true);
        require(count(broken, ComboPilot.Kind.PERSIST_DAMAGE_RESOLVED) == 1
                        && count(broken, ComboPilot.Kind.PERSIST_CYCLE_RESOLVED) == 0 && !broken.focalWin,
                "do not repeat after Giada is removed before persist returns the Angel: " + broken);
        System.out.println("PASS native-persist-damage-disrupted");
        for (String scenario : List.of("native-life-blocked", "native-treasure-short", "native-staff-neutral",
                "native-evolve-one-fodder", "native-copy-short-mana", "native-grave-blocked")) {
            var blocked = run(fixtures, scenario, 0, true);
            require(count(blocked, ComboPilot.Kind.NATIVE_OFFER) == 0
                            && count(blocked, ComboPilot.Kind.SAC_DRAIN_OFFER) == 0
                            && count(blocked, ComboPilot.Kind.LOOP_TAP) == 0 && !blocked.focalWin,
                    "do not start if the payoff is blocked: " + scenario + " " + blocked);
            System.out.println("PASS " + scenario);
        }
    }

    private static long count(Position position, ComboPilot.Kind kind) {
        return position.decisions.stream().filter(decision -> decision.kind() == kind).count();
    }

    private static Game newGame(int focalSeat, List<ComboPilot.Registration> plans, List<ManaLoopRecipe> recipes,
                                List<ComboPilot.Decision> trace, PilotProgress progress, boolean ringInDeck,
                                boolean stockFirst) {
        // Fixture positions are injected, not rolled; pin the game-thread RNG so
        // the harness is reproducible. Forge never reseeds its thread-local
        // MyRandom, so unseeded runs start from different stream offsets and
        // stock-AI tiebreaks can flip between otherwise identical runs. Fixed
        // positions and every assertion are unchanged. Shuffled --game runs do
        // not go through this harness and keep real shuffling.
        MyRandom.setRandom(new java.util.Random(FIXTURE_RANDOM_SEED));
        GameRules rules = new GameRules(GameType.Commander);
        rules.setAppliedVariants(Set.of(GameType.Commander));
        List<RegisteredPlayer> registered = new ArrayList<>();
        for (int seat = 0; seat < POD_SIZE; seat++) {
            String name = "Seat " + (seat + 1);
            var lobby = seat == focalSeat && (!plans.isEmpty() || !recipes.isEmpty())
                    ? ComboPilot.focalSeat(name, plans, recipes, decision -> {
                        trace.add(decision);
                        progress.onDecision(decision);
                    }, progress, stockFirst)
                    : new LobbyPlayerAi(name, Set.of());
            var deck = new Deck(name);
            if (seat == focalSeat && ringInDeck) {
                deck.getMain().add(StaticData.instance().getCommonCards().getCard(ComboDrawAccess.SOURCE));
            }
            registered.add(RegisteredPlayer.forCommander(deck).setPlayer(lobby));
        }
        Game game = new Match(rules, registered, "Companion pilot fixtures").createGame();
        game.setNoGUIUser();
        game.subscribeToEvents(progress);
        return game;
    }

    private static Position run(Path fixtures, String scenario, int focalSeat,
                                boolean custom) throws Exception {
        return run(fixtures, scenario, focalSeat, custom, false, Map.of());
    }

    private static Position run(Path fixtures, String scenario, int focalSeat, boolean custom, boolean stockFirst,
                                Map<String, String> overrides) throws Exception {
        Properties data = new Properties();
        read(fixtures.resolve("oracle-consultation.properties"), data);
        if (!scenario.equals("oracle-consultation")) read(fixtures.resolve(scenario + ".properties"), data);
        data.putAll(overrides);

        String absentName = data.getProperty("absentName");
        String library = data.getProperty("library");
        require(absentName != null && Arrays.stream(library.split(";")).noneMatch(absentName::equals),
                "fixture must declare a card name absent from its library");
        PhaseType initialPhase = PhaseType.valueOf(data.getProperty("phase"));
        var trace = new ArrayList<ComboPilot.Decision>();
        var submitted = Set.of(data.getProperty("deckPieces", ORACLE + ";" + CONSULTATION).split(";"));
        String recipeId = data.getProperty("manaRecipe");
        String recastId = data.getProperty("recastRecipe");
        String persistId = data.getProperty("persistRecipe");
        String sacDrainId = data.getProperty("sacDrainRecipe");
        String nativeId = data.getProperty("nativeRecipe");
        boolean builtIns = data.containsKey("withReviewedPlans")
                || (recipeId == null && recastId == null && persistId == null && sacDrainId == null && nativeId == null);
        var plans = new ArrayList<ComboPilot.Registration>();
        if (custom && builtIns) plans.addAll(ComboPilot.plansFor(submitted, absentName));
        var recipeIds = custom && recipeId != null ? Set.of(recipeId.split(";")) : Set.<String>of();
        var recipes = recipeIds.isEmpty() ? List.<ManaLoopRecipe>of()
                : ManaLoopRecipe.load(fixtures.resolve(data.getProperty("recipeFile", "mana-loops.tsv"))).stream()
                        .filter(recipe -> recipeIds.contains(recipe.id())).toList();
        if (custom && recastId != null) {
            var recast = ManaLoopRecipe.loadFile(fixtures.resolve(data.getProperty("recipeFile", "top-recast.tsv"))).top().stream()
                    .filter(r -> r.plan().id().equals(recastId)).findFirst().orElseThrow();
            plans.add(new ComboPilot.Registration(recast.plan(), () -> new TopRecastLine(recast)));
        }
        if (custom && persistId != null) {
            var ids = Set.of(persistId.split(";"));
            var persist = ManaLoopRecipe.loadFile(fixtures.resolve(data.getProperty("recipeFile", "persist-mill.tsv"))).persist();
            int before = plans.size();
            for (var recipe : persist) {
                if (ids.contains(recipe.plan().id())) {
                    plans.add(new ComboPilot.Registration(recipe.plan(), () -> new PersistMillLine(recipe)));
                }
            }
            require(plans.size() == before + ids.size(), "unknown persist fixture recipe: " + persistId);
        }
        if (custom && sacDrainId != null) {
            var recipe = ManaLoopRecipe.loadFile(fixtures.resolve("sac-drain.tsv")).sacDrain().stream()
                    .filter(r -> r.plan().id().equals(sacDrainId)).findFirst().orElseThrow();
            plans.add(new ComboPilot.Registration(recipe.plan(), () -> new SacDrainLine(recipe)));
        }
        if (custom && nativeId != null) {
            var recipe = ManaLoopRecipe.loadFile(fixtures.resolve(data.getProperty("recipeFile", "native-payoffs.tsv"))).nativePayoffs().stream()
                    .filter(r -> r.plan().id().equals(nativeId)).findFirst().orElseThrow();
            plans.add(new ComboPilot.Registration(recipe.plan(), recipe::create));
        }
        require(!custom || !plans.isEmpty() || !recipes.isEmpty(), "fixture must enable at least one plan");
        var progress = new PilotProgress(new Gson());
        Game game = newGame(focalSeat, plans, recipes, trace, progress, data.containsKey("ringInDeck"), stockFirst);

        for (int seat = 0; seat < POD_SIZE; seat++) {
            Class<?> expected = custom && seat == focalSeat
                    ? ComboPilot.class : PlayerControllerAi.class;
            require(game.getRegisteredPlayers().get(seat).getController().getClass() == expected,
                    "unexpected controller in seat " + (seat + 1));
        }

        int activeOffset = Integer.parseInt(data.getProperty("activeSeatOffset", data.containsKey("previousSeatActive") ? "-1" : "0"));
        int activeSeat = Math.floorMod(focalSeat + activeOffset, POD_SIZE);
        int opponentSeat = activeSeat == focalSeat ? (focalSeat + 1) % POD_SIZE : activeSeat;
        String opposingBoard = data.getProperty("allOpponentsBattlefield", "");
        var lines = new ArrayList<>(List.of(
                "turn=4", "activeplayer=p" + activeSeat, "activephase=" + initialPhase.name()));
        for (int seat = 0; seat < POD_SIZE; seat++) {
            String p = "p" + seat;
            String life = data.getProperty("opponentLife", "40");
            lines.add(p + "life=" + (seat == focalSeat ? data.getProperty("focalLife", "40")
                    : seat == opponentSeat ? life : data.getProperty("otherOpponentsLife", life)));
            lines.add(p + "landsplayed=" + (seat == focalSeat ? data.getProperty("landsPlayed", "1") : "1"));
            lines.add(p + "hand=" + (seat == focalSeat ? data.getProperty("hand")
                    : seat == opponentSeat ? data.getProperty("opponentHand", "") : ""));
            lines.add(p + "library=" + (seat == focalSeat ? library : "Plains;Plains;Plains;Plains"));
            lines.add(p + "battlefield=" + (seat == focalSeat ? data.getProperty("battlefield")
                    : seat == opponentSeat ? data.getProperty("opponentBattlefield", opposingBoard) : opposingBoard));
            if (seat == focalSeat) {
                if (data.containsKey("command")) lines.add(p + "command=" + data.getProperty("command"));
                if (data.containsKey("focalManaPool")) lines.add(p + "manapool=" + data.getProperty("focalManaPool"));
                if (data.containsKey("exile")) lines.add(p + "exile=" + data.getProperty("exile"));
                if (data.containsKey("graveyard")) lines.add(p + "graveyard=" + data.getProperty("graveyard"));
            }
        }
        Player focal = game.getRegisteredPlayers().get(focalSeat);
        Player active = game.getRegisteredPlayers().get(activeSeat);
        game.setAge(GameStage.Play);
        var phases = game.getPhaseHandler();
        phases.setupFirstTurn(active, () -> {
            GameState state = new GameState();
            state.parse(lines);
            state.applyToGame(game);
            if (data.containsKey("previousCommanderCast")) {
                require(focal.getCommanders().size() == 1, "fixture needs exactly one commander to tax");
                focal.incCommanderCast(focal.getCommanders().get(0));
            }
            if (data.containsKey("commanderRoundTrip")) {
                var commander = focal.getCommanders().get(0);
                var creature = game.getAction().moveToPlay(commander, null, forge.game.ability.AbilityKey.newMap());
                var buried = game.getAction().moveToGraveyard(creature, null);
                game.getAction().moveToCommand(buried, null);
            }
            if (data.containsKey("preventRecastEntry")) {
                var source = ManaLoopPilot.battlefield(focal).get("Foundry Inspector");
                // Fixture-only replacement. It leaves casting legal and prevents the permanent's move.
                source.addReplacementEffect(forge.game.replacement.ReplacementHandler.parseReplacement(
                        "Event$ Moved | Origin$ Stack | Destination$ Battlefield | ValidCard$ Card.namedSensei's Divining Top"
                                + " | ActiveZones$ Battlefield | Prevent$ True | Layer$ CantHappen", source, true));
            }
            phases.setPriority(focal);
        });
        require(phases.getPhase() == initialPhase && phases.getPlayerTurn() == active,
                "Forge did not load the intended phase and active seat");
        if (data.containsKey("probeAttack")) {
            var probe = new Combat(focal);
            int targetOffset = Integer.parseInt(data.getProperty("probeAttack"));
            var target = game.getRegisteredPlayers().get((focalSeat + targetOffset) % POD_SIZE);
            for (var card : focal.getCreaturesInPlay()) probe.addAttacker(card, target);
            require(forge.game.combat.CombatUtil.validateAttackers(probe), "invalid return-swing fixture attacks");
            var held = ReturnSwing.holdbacks(probe).stream().map(c -> c.getName()).toList();
            require(String.join(";", held).equals(data.getProperty("expectedHoldbacks")),
                    "expected holdbacks " + data.getProperty("expectedHoldbacks") + ", got " + held + " for " + overrides);
        }
        if (data.containsKey("openingAttack")) {
            var combat = new Combat(active);
            var attacker = ManaLoopPilot.battlefield(active).get(data.getProperty("openingAttack"));
            require(combat.getDefenders().contains(focal) && attacker != null, "invalid opening attack");
            combat.addAttacker(attacker, focal);
            phases.setCombat(combat);
        }
        if (data.containsKey("openingTopStack")) {
            var top = ManaLoopPilot.battlefield(focal).get("Sensei's Divining Top");
            switch (data.getProperty("openingTopStack")) {
                case "look" -> {
                    var look = ManaLoopPilot.find(top, ApiType.RearrangeTopOfLibrary).copy(focal);
                    // Start with the one-mana activation already paid for and on the stack.
                    game.getStack().add(look);
                }
                case "disenchant" -> {
                    var removal = active.getCardsIn(ZoneType.Hand).get(0).getFirstSpellAbility().copy(active);
                    removal.getTargets().add(top);
                    require(ComputerUtil.playStack(removal, active, game), "fixture Disenchant did not go on the stack");
                }
                default -> throw new IllegalArgumentException("unknown opening Top stack");
            }
            phases.setPriority(focal);
        }
        if (data.containsKey("openingEdict")) {
            var edict = active.getCardsIn(ZoneType.Hand).get(0).getFirstSpellAbility().copy(active);
            edict.getTargets().add(focal);
            require(ComputerUtil.playStack(edict, active, game), "fixture Diabolic Edict did not go on the stack");
            phases.setPriority(focal);
        }
        if (data.containsKey("openingSearch")) {
            var name = data.getProperty("openingSearch");
            var source = focal.getCardsIn(ZoneType.Hand).stream().filter(c -> name.equals(c.getName())).findFirst().orElse(null);
            var search = (source != null ? source.getFirstSpellAbility()
                    : ManaLoopPilot.find(ManaLoopPilot.battlefield(focal).get(name), ApiType.ChangeZone)).copy(focal);
            if (data.containsKey("openingSearchX")) search.setXManaCostPaid(Integer.parseInt(data.getProperty("openingSearchX")));
            require(ComputerUtil.playStack(search, focal, game), "fixture search did not go on the stack");
            phases.setPriority(focal);
        }
        require(focal.getCardsIn(ZoneType.Library).size() == library.split(";").length,
                "Forge did not load the intended library");

        int steps = 0;
        int stepLimit = Integer.parseInt(data.getProperty("stepLimit", "80"));
        String removeDuringUntap = data.getProperty("removeDuringUntap", data.getProperty("removeDuringCharge"));
        String removeDuringTutor = data.getProperty("removeDuringTutor");
        String disruptedTutor = data.getProperty("removeDuringTutorName", "Demonic Tutor");
        String removeDuringPersist = data.getProperty("removeDuringPersist");
        if ("".equals(removeDuringPersist)) removeDuringPersist = null;
        boolean removeDrainTarget = data.containsKey("removeDrainTarget");
        ApiType disruptionApi = data.containsKey("removeDuringCharge") ? ApiType.PutCounter : ApiType.Untap;
        boolean removed = false;
        boolean skipRecast = data.containsKey("skipRecast");
        boolean skippedRecast = false;
        int throughTurn = Integer.parseInt(data.getProperty("throughTurn", "-1"));
        while (!game.isGameOver() && (throughTurn < 0 ? phases.getPhase() == initialPhase : phases.getTurn() <= throughTurn)
                && steps++ < stepLimit) {
            if (skipRecast && !skippedRecast && phases.getPriorityPlayer() == focal
                    && game.getStack().isEmpty() && focal.getNumDrawnThisTurn() == 1) {
                // Get the real offered spell without submitting it to the stack.
                var offered = ((ComboPilot) focal.getController()).chooseSpellAbilityToPlay();
                require(offered.size() == 1 && offered.get(0).isSpell()
                        && offered.get(0).getHostCard().isInZone(ZoneType.Library), "expected a guided recast");
                skippedRecast = true;
            }
            phases.mainLoopStep();
            if (removeDrainTarget && !removed) {
                for (var entry : game.getStack()) {
                    var ability = entry.getSpellAbility();
                    if (ability.getApi() == ApiType.PutCounter && ability.isAbility()
                            && ability.getHostCard().getName().equals("Yawgmoth, Thran Physician")
                            && ability.getTargetCard() != null) {
                        game.getAction().moveToGraveyard(ability.getTargetCard(), null);
                        removed = true;
                        break;
                    }
                }
            }
            if (removeDuringTutor != null && !removed && !game.getStack().isEmpty()
                    && game.getStack().peekAbility().getHostCard().getName().equals(disruptedTutor)) {
                game.getAction().moveToGraveyard(ManaLoopPilot.battlefield(focal).get(removeDuringTutor), null);
                removed = true;
            }
            if (removeDuringPersist != null && !removed && !game.getStack().isEmpty()
                    && game.getStack().peekAbility().getApi() == ApiType.ChangeZone
                    && game.getStack().peekAbility().isTrigger()) {
                game.getAction().moveToGraveyard(ManaLoopPilot.battlefield(focal).get(removeDuringPersist), null);
                removed = true;
            }
            if (removeDuringUntap != null && !removed && !game.getStack().isEmpty()) {
                var top = game.getStack().peekAbility();
                if (top.getApi() == disruptionApi && top.getActivatingPlayer() == focal
                        && top.getHostCard().getName().equals(removeDuringUntap)) {
                    // Inject a public board change at a specific engine checkpoint, with untap pending.
                    game.getAction().moveToGraveyard(top.getHostCard(), null);
                    removed = true;
                }
            }
        }
        require(steps < stepLimit, "Forge did not complete the fixture phase");
        require((removeDuringUntap == null && removeDuringPersist == null && removeDuringTutor == null && !removeDrainTarget) || removed,
                "fixture could not disrupt the action");
        require(!skipRecast || skippedRecast, "fixture did not intercept the recast offer");
        String expectedTopZone = data.getProperty("expectedTopZone");
        if (expectedTopZone != null) {
            require(namesIn(focal, ZoneType.valueOf(expectedTopZone)).contains("Sensei's Divining Top"),
                    scenario + ": Top did not reach " + expectedTopZone);
        }
        var outcome = game.getOutcome();
        boolean oracleWin = outcome != null && outcome.isWinner(focal.getRegisteredPlayer())
                && OracleConsultationPilot.ORACLE.equals(outcome.getWinSpellEffect());
        var opponentLibraries = new ArrayList<Integer>();
        var opponentLives = new ArrayList<Integer>();
        var eliminatedSeats = new ArrayList<Integer>();
        for (int seat = 0; seat < POD_SIZE; seat++) {
            Player other = game.getRegisteredPlayers().get(seat);
            if (other == focal) continue;
            opponentLibraries.add(other.getCardsIn(ZoneType.Library).size());
            opponentLives.add(other.getLife());
            if (other.hasLost()) eliminatedSeats.add(seat + 1);
        }
        return new Position(List.copyOf(trace), oracleWin, outcome != null && outcome.isWinner(focal.getRegisteredPlayer()),
                focal.getCardsIn(ZoneType.Library).size(),
                focal.getCardsIn(ZoneType.Exile).size(), namesIn(focal, ZoneType.Battlefield),
                namesIn(focal, ZoneType.Hand), namesIn(focal, ZoneType.Library), namesIn(focal, ZoneType.Graveyard),
                List.copyOf(opponentLibraries),
                List.copyOf(eliminatedSeats), focal.getCardsIn(ZoneType.Battlefield).stream()
                .filter(c -> c.getEnchantingCard() != null)
                .map(c -> c.getName() + "->" + c.getEnchantingCard().getName()).toList(),
                focal.getLife(), List.copyOf(opponentLives), progress.setupChecks(), progress.engineExits(),
                progress.verifiedActions(), progress.recastRejections());
    }

    private static List<String> namesIn(Player player, ZoneType zone) {
        var names = new ArrayList<String>();
        for (var card : player.getCardsIn(zone)) names.add(card.getName());
        return List.copyOf(names);
    }

    private static void read(Path file, Properties into) throws Exception {
        try (var reader = Files.newBufferedReader(file)) {
            into.load(reader);
        }
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static void requireSetup(Position position, String plan, ComboSetup.Stage stage,
                                     ComboSetup.Status status, String card) {
        require(position.setup.stream().anyMatch(check -> check.planId().equals(plan) && check.stage() == stage
                        && check.status() == status && java.util.Objects.equals(check.card(), card)),
                plan + " missing " + stage + " " + status + " for " + card + ": " + position.setup);
    }

    private static void requireRecastRejection(Position position, PilotProgress.RecastRejectionKind kind, String card) {
        require(position.recastRejections != null && position.recastRejections.stream()
                        .anyMatch(rejection -> rejection.kind() == kind && rejection.card().equals(card)),
                "missing recast rejection " + kind + " for " + card + ": " + position.recastRejections);
    }

    private record Position(List<ComboPilot.Decision> decisions, boolean oracleWin, boolean focalWin,
                            int librarySize, int exiledCards, List<String> battlefield,
                            List<String> hand, List<String> library, List<String> graveyard, List<Integer> opponentLibraries,
                            List<Integer> eliminatedSeats, List<String> attachments, int focalLife,
                            List<Integer> opponentLives, List<PilotProgress.SetupCheck> setup,
                            List<PilotProgress.EngineExit> engineExits, List<PilotProgress.PilotAction> verifiedActions,
                            List<PilotProgress.RecastRejection> recastRejections) {}
}
