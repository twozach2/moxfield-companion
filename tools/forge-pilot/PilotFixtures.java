package companion.forgepilot;

import forge.GuiDesktop;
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
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.player.RegisteredPlayer;
import forge.game.zone.ZoneType;
import forge.gui.GuiBase;
import forge.model.FModel;
import forge.util.ThreadUtil;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static companion.forgepilot.ComboPilot.Kind.NAME_CARD;
import static companion.forgepilot.ComboPilot.Kind.OFFER_ACTION;
import static companion.forgepilot.ComboPilot.Kind.OFFER_TUTOR;
import static companion.forgepilot.ComboPilot.Kind.SELECT_TUTOR_TARGET;
import static companion.forgepilot.OracleConsultationPilot.CONSULTATION;
import static companion.forgepilot.OracleConsultationPilot.ORACLE;
import static companion.forgepilot.PainterGrindstoneLine.PAINTER;
import static companion.forgepilot.PainterGrindstoneLine.GRINDSTONE;

/** Fixed Commander positions run with the pinned engine's regular priority loop. */
public final class PilotFixtures {
    private static final int POD_SIZE = 4;
    private static final ComboPlan ORACLE_PLAN = OracleConsultationPilot.PLAN;
    private static final ComboPlan PAINTER_PLAN = PainterGrindstoneLine.PLAN;
    private static final List<ComboPilot.Decision> ORACLE_WIN = List.of(
            decision(ORACLE_PLAN, OFFER_ACTION, ORACLE),
            decision(ORACLE_PLAN, OFFER_ACTION, CONSULTATION),
            decision(ORACLE_PLAN, NAME_CARD, "Black Lotus"));

    public static void main(String[] args) {
        try {
            if (args.length != 1) throw new IllegalArgumentException("expected fixture directory");
            GuiBase.setInterface(new GuiDesktop());
            FModel.initialize(null, null);
            Path fixtures = Path.of(args[0]);
            var done = new CompletableFuture<Void>();
            // Schedule on Forge's own game thread. No random decks, draws, or mulligans.
            ThreadUtil.invokeInGameThread(() -> {
                try {
                    runAll(fixtures);
                    done.complete(null);
                } catch (Exception | AssertionError failure) {
                    done.completeExceptionally(failure);
                }
            });
            done.get(45, TimeUnit.SECONDS);
        } catch (Exception | AssertionError failure) {
            failure.printStackTrace(System.err);
            System.exit(1);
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
        runRecastCases(fixtures);
        runLifeRecastCases(fixtures);
        runPersistCases(fixtures);
        runSacDrainCases(fixtures);
        runNativePayoffCases(fixtures);
        runRecipeCoverageCases(fixtures);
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
                        && TopRecastLine.VERSION.equals(full.policy()),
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
                        && "persist-assembly-v10".equals(persist.policy()),
                "coverage must accept a persist support commander");
        var wrongZone = PilotMatch.recipeCoverage(4, Set.of("Giada, Font of Hope", "Altar of Dementia"),
                Set.of("Twilight Shepherd"), persists);
        require(!wrongZone.eligibleWithFile() && wrongZone.plans().isEmpty(),
                "coverage must not accept the recur target in the command zone");
        var mana = ManaLoopRecipe.loadFile(fixtures.resolve("shuffled/recipes.tsv"));
        var supported = PilotMatch.recipeCoverage(5, Set.of("Basalt Monolith", "Staff of Domination"),
                Set.of("Kinnan, Bonder Prodigy"), mana);
        require(supported.matchingRecipes().equals(List.of("feasibility:basalt"))
                        && ManaLoopPilot.VERSION.equals(supported.policy()),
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
            System.out.println("PASS " + scenario);
        }
        for (String scenario : List.of("persist-exile", "persist-no-support", "persist-locked")) {
            var result = run(fixtures, scenario, 0, true);
            var expected = scenario.equals("persist-no-support") ? List.of()
                    : List.of(ComboPilot.Kind.PERSIST_ALL_AVAILABLE, ComboPilot.Kind.PERSIST_ASSEMBLED);
            require(result.decisions.stream().map(ComboPilot.Decision::kind).toList().equals(expected)
                            && result.opponentLibraries.equals(List.of(4, 4, 4)),
                    scenario + " must not attempt a blocked cycle: " + result);
            System.out.println("PASS " + scenario);
        }
        var disrupted = run(fixtures, "persist-disrupted", 0, true);
        require(disrupted.decisions.stream().map(ComboPilot.Decision::kind).toList().equals(
                        List.of(ComboPilot.Kind.PERSIST_ALL_AVAILABLE, ComboPilot.Kind.PERSIST_ASSEMBLED,
                                ComboPilot.Kind.PERSIST_SACRIFICE)),
                "removing the support with persist on the stack must stop the line: " + disrupted);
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
            System.out.println("PASS " + scenario);
        }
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
                "mana-discount-counter-cast", "starting-toph")) {
            var data = new Properties();
            read(fixtures.resolve(scenario + ".properties"), data);
            Position result = run(fixtures, scenario, 0, true);
            var expected = expectedLoop(data);
            require(result.decisions.stream().map(d -> d.kind().name()).toList().equals(expected)
                            && result.decisions.stream().allMatch(d -> d.planId().equals(data.getProperty("manaRecipe"))),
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

    private static List<ComboPilot.Decision> tutorTrace(ComboPlan plan, String selected) {
        return List.of(decision(plan, OFFER_TUTOR, ComboPilot.TUTOR), decision(plan, SELECT_TUTOR_TARGET, selected));
    }

    private static void runRecastCases(Path fixtures) throws Exception {
        for (String scenario : List.of("recast-forge", "recast-future", "recast-reconfigure", "recast-immortal-sun",
                "recast-mechanaut", "recast-countered", "recast-offer-only", "recast-no-return",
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
        System.out.println("PASS recast-life-assembly");
        for (String scenario : List.of("recast-life-no-reserve", "recast-life-short-library", "recast-life-no-gain",
                "recast-life-no-lethal-target")) {
            var result = run(fixtures, scenario, 0, true);
            require(result.decisions.isEmpty() && result.eliminatedSeats.isEmpty(),
                    "no guided payment or activation when the line cannot reach its payoff: " + scenario + " " + result);
            System.out.println("PASS " + scenario);
        }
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
                                List<ComboPilot.Decision> trace) {
        GameRules rules = new GameRules(GameType.Commander);
        rules.setAppliedVariants(Set.of(GameType.Commander));
        List<RegisteredPlayer> registered = new ArrayList<>();
        for (int seat = 0; seat < POD_SIZE; seat++) {
            String name = "Seat " + (seat + 1);
            var lobby = seat == focalSeat && (!plans.isEmpty() || !recipes.isEmpty())
                    ? ComboPilot.focalSeat(name, plans, recipes, trace::add)
                    : new LobbyPlayerAi(name, Set.of());
            registered.add(RegisteredPlayer.forCommander(new Deck(name)).setPlayer(lobby));
        }
        Game game = new Match(rules, registered, "Companion pilot fixtures").createGame();
        game.setNoGUIUser();
        return game;
    }

    private static Position run(Path fixtures, String scenario, int focalSeat,
                                boolean custom) throws Exception {
        Properties data = new Properties();
        read(fixtures.resolve("oracle-consultation.properties"), data);
        if (!scenario.equals("oracle-consultation")) read(fixtures.resolve(scenario + ".properties"), data);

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
        var plans = custom && recipeId == null && recastId == null && persistId == null && sacDrainId == null && nativeId == null
                ? ComboPilot.plansFor(submitted, absentName) : List.<ComboPilot.Registration>of();
        var recipes = custom && recipeId != null ? ManaLoopRecipe.load(fixtures.resolve(data.getProperty("recipeFile", "mana-loops.tsv"))).stream()
                .filter(recipe -> recipe.id().equals(recipeId)).toList() : List.<ManaLoopRecipe>of();
        if (custom && recastId != null) {
            var recast = ManaLoopRecipe.loadFile(fixtures.resolve(data.getProperty("recipeFile", "top-recast.tsv"))).top().stream()
                    .filter(r -> r.plan().id().equals(recastId)).findFirst().orElseThrow();
            plans = List.of(new ComboPilot.Registration(recast.plan(), () -> new TopRecastLine(recast)));
        }
        if (custom && persistId != null) {
            var persist = ManaLoopRecipe.loadFile(fixtures.resolve(data.getProperty("recipeFile", "persist-mill.tsv"))).persist().stream()
                    .filter(r -> r.plan().id().equals(persistId)).findFirst().orElseThrow();
            plans = List.of(new ComboPilot.Registration(persist.plan(), () -> new PersistMillLine(persist)));
        }
        if (custom && sacDrainId != null) {
            var recipe = ManaLoopRecipe.loadFile(fixtures.resolve("sac-drain.tsv")).sacDrain().stream()
                    .filter(r -> r.plan().id().equals(sacDrainId)).findFirst().orElseThrow();
            plans = List.of(new ComboPilot.Registration(recipe.plan(), () -> new SacDrainLine(recipe)));
        }
        if (custom && nativeId != null) {
            var recipe = ManaLoopRecipe.loadFile(fixtures.resolve(data.getProperty("recipeFile", "native-payoffs.tsv"))).nativePayoffs().stream()
                    .filter(r -> r.plan().id().equals(nativeId)).findFirst().orElseThrow();
            plans = List.of(new ComboPilot.Registration(recipe.plan(), recipe::create));
        }
        require(!custom || !plans.isEmpty() || !recipes.isEmpty(), "fixture must enable at least one plan");
        Game game = newGame(focalSeat, plans, recipes, trace);

        for (int seat = 0; seat < POD_SIZE; seat++) {
            Class<?> expected = custom && seat == focalSeat
                    ? ComboPilot.class : PlayerControllerAi.class;
            require(game.getRegisteredPlayers().get(seat).getController().getClass() == expected,
                    "unexpected controller in seat " + (seat + 1));
        }

        var lines = new ArrayList<>(List.of(
                "turn=4", "activeplayer=p" + focalSeat, "activephase=" + initialPhase.name()));
        for (int seat = 0; seat < POD_SIZE; seat++) {
            String p = "p" + seat;
            lines.add(p + "life=" + (seat == focalSeat ? data.getProperty("focalLife", "40") : data.getProperty("opponentLife", "40")));
            lines.add(p + "landsplayed=" + (seat == focalSeat ? data.getProperty("landsPlayed", "1") : "1"));
            lines.add(p + "hand=" + (seat == focalSeat ? data.getProperty("hand") : ""));
            lines.add(p + "library=" + (seat == focalSeat ? library : "Plains;Plains;Plains;Plains"));
            lines.add(p + "battlefield=" + (seat == focalSeat ? data.getProperty("battlefield")
                    : seat == (focalSeat + 1) % POD_SIZE ? data.getProperty("opponentBattlefield", "") : ""));
            if (seat == focalSeat) {
                if (data.containsKey("command")) lines.add(p + "command=" + data.getProperty("command"));
                if (data.containsKey("exile")) lines.add(p + "exile=" + data.getProperty("exile"));
                if (data.containsKey("graveyard")) lines.add(p + "graveyard=" + data.getProperty("graveyard"));
            }
        }
        Player focal = game.getRegisteredPlayers().get(focalSeat);
        game.setAge(GameStage.Play);
        var phases = game.getPhaseHandler();
        phases.setupFirstTurn(focal, () -> {
            GameState state = new GameState();
            state.parse(lines);
            state.applyToGame(game);
            if (data.containsKey("preventRecastEntry")) {
                var source = ManaLoopPilot.battlefield(focal).get("Foundry Inspector");
                // Fixture-only replacement. It leaves casting legal and prevents the permanent's move.
                source.addReplacementEffect(forge.game.replacement.ReplacementHandler.parseReplacement(
                        "Event$ Moved | Origin$ Stack | Destination$ Battlefield | ValidCard$ Card.namedSensei's Divining Top"
                                + " | ActiveZones$ Battlefield | Prevent$ True | Layer$ CantHappen", source, true));
            }
            phases.setPriority(focal);
        });
        require(phases.getPhase() == initialPhase && phases.getPlayerTurn() == focal,
                "Forge did not load the intended phase and active seat");
        require(focal.getCardsIn(ZoneType.Library).size() == library.split(";").length,
                "Forge did not load the intended library");

        int steps = 0;
        int stepLimit = Integer.parseInt(data.getProperty("stepLimit", "80"));
        String removeDuringUntap = data.getProperty("removeDuringUntap", data.getProperty("removeDuringCharge"));
        String removeDuringPersist = data.getProperty("removeDuringPersist");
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
        require((removeDuringUntap == null && removeDuringPersist == null && !removeDrainTarget) || removed,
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
                namesIn(focal, ZoneType.Hand), namesIn(focal, ZoneType.Library), List.copyOf(opponentLibraries),
                List.copyOf(eliminatedSeats), focal.getCardsIn(ZoneType.Battlefield).stream()
                .filter(c -> c.getEnchantingCard() != null)
                .map(c -> c.getName() + "->" + c.getEnchantingCard().getName()).toList(),
                focal.getLife(), List.copyOf(opponentLives));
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

    private record Position(List<ComboPilot.Decision> decisions, boolean oracleWin, boolean focalWin,
                            int librarySize, int exiledCards, List<String> battlefield,
                            List<String> hand, List<String> library, List<Integer> opponentLibraries,
                            List<Integer> eliminatedSeats, List<String> attachments, int focalLife,
                            List<Integer> opponentLives) {}
}
