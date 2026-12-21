package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CounterEnumType;
import forge.game.event.GameEventSpellResolved;
import forge.game.phase.PhaseType;
import forge.game.player.Player;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.SpellAbility;
import forge.game.staticability.StaticAbilityMode;
import forge.game.trigger.Trigger;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/** Assemble two-piece lines and start or continue only their declared native effects. */
final class NativePayoffLine implements ComboLine {
    static final String VERSION = "native-payoff-v13";
    private static final int MAX_COPIES = 48;
    private static final int MAX_DRAWS = 48;

    enum Mode {
        LIFE_FEEDBACK("@life-feedback"), DRAW_DAMAGE("@draw-damage"), COPY_DRAIN("@copy-drain"),
        COUNTER_TURN("@counter-turn"), TREASURE_WIN("@treasure-win"), STAFF_MANA("@staff-mana"),
        BLINK_MANA("@blink-mana"), FLICKER_MANA("@flicker-mana"), UPKEEP_RECUR("@upkeep-recur"),
        GRAVE_DRAIN("@grave-drain"), TAP_TREASURE("@tap-treasure"), COMBAT_MANA("@combat-mana"),
        RIPPLE_COMBAT("@ripple-combat"), CLONE_DAMAGE("@clone-damage"), TOKEN_COMBAT("@token-combat"),
        SPELL_COPY("@spell-copy"), TOKEN_MANA("@token-mana"), LAND_REPLAY("@land-replay"),
        ETB_PERSIST("@etb-persist"), ETB_BLINK("@etb-blink"), ESCAPE_STORM("@escape-storm"),
        EVOLVE_DRAIN("@evolve-drain");

        final String tag;
        Mode(String tag) { this.tag = tag; }
        static Mode byTag(String tag) {
            return Arrays.stream(values()).filter(mode -> mode.tag.equals(tag)).findFirst().orElse(null);
        }
    }

    record Recipe(Mode mode, ComboPlan plan) {
        String first() { return plan.pieces().get(0).name(); }
        String second() { return plan.pieces().get(1).name(); }

        ComboLine create() {
            return switch (mode) {
                case STAFF_MANA -> new StaffManaLine(plan);
                case BLINK_MANA, FLICKER_MANA -> new BlinkManaLine(plan, mode == Mode.FLICKER_MANA);
                case UPKEEP_RECUR -> new UpkeepRecursionLine(plan);
                case GRAVE_DRAIN -> new GraveDrainLine(plan);
                case TAP_TREASURE -> new TapTreasureLine(plan);
                case COMBAT_MANA -> new CombatManaLine(plan);
                case RIPPLE_COMBAT, CLONE_DAMAGE -> new FiniteStrategyLine(plan, mode == Mode.RIPPLE_COMBAT);
                case TOKEN_COMBAT -> new TokenCombatLine(plan);
                case SPELL_COPY -> new SpellCopyLine(plan);
                case TOKEN_MANA -> new TokenManaLine(plan);
                case LAND_REPLAY -> new LandReplayLine(plan);
                case ETB_PERSIST, ETB_BLINK -> new EtbRepeatLine(plan, mode == Mode.ETB_BLINK);
                case ESCAPE_STORM -> new EscapeStormLine(plan);
                case EVOLVE_DRAIN -> new EvolveDrainLine(plan);
                default -> new NativePayoffLine(this);
            };
        }

        boolean matchesDeck(Set<String> main, Set<String> commanders) {
            return switch (mode) {
                case UPKEEP_RECUR, TAP_TREASURE, RIPPLE_COMBAT, TOKEN_MANA, ETB_PERSIST, ETB_BLINK ->
                        plan.pieces().stream().skip(1).allMatch(p -> main.contains(p.name()))
                        && (main.contains(first()) || commanders.contains(first()));
                case CLONE_DAMAGE -> main.contains(plan.pieces().get(2).name())
                        && (main.contains(first()) || commanders.contains(first()))
                        && (main.contains(second()) || commanders.contains(second()));
                default -> plan.isInDeck(main);
            };
        }
    }

    private final Recipe recipe;
    private final Set<String> deployments = new HashSet<>();
    private ComboPilot observer;
    private int turn = -1;
    private int started = -1;
    private int offeredId = -1;
    private int copyHost = -1;
    private int copies;
    private int draws;
    private int savedValue;
    private int expectedValue;
    private ComboPilot.Kind actionKind;

    NativePayoffLine(Recipe recipe) { this.recipe = recipe; }
    @Override public ComboPlan plan() { return recipe.plan(); }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) { return actionKind; }

    private void refresh(Player player) {
        int current = player.getGame().getPhaseHandler().getTurn();
        if (turn == current) return;
        turn = current;
        offeredId = copyHost = -1;
        copies = draws = 0;
        deployments.clear();
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        refresh(p);
        var game = p.getGame();
        var stack = game.getStack();
        if (stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty()) return null;
        var board = ManaLoopPilot.battlefield(p);
        var first = board.get(recipe.first());
        var second = board.get(recipe.second());
        var hand = ManaLoopAssembly.hand(p);
        var visibleFirst = first == null ? hand.get(recipe.first()) : first;
        var visibleSecond = second == null ? hand.get(recipe.second()) : second;
        if (visibleFirst == null || visibleSecond == null || !shape(visibleFirst, visibleSecond)
                || disabled(p)) return null;
        var mode = recipe.mode();
        if (first != null && second != null && mode == Mode.COUNTER_TURN && started != turn
                && game.getPhaseHandler().getPlayerTurn() == p
                && (pilot.isOwnMain() || game.getPhaseHandler().getPhase() == PhaseType.COMBAT_DECLARE_ATTACKERS
                || game.getPhaseHandler().getPhase() == PhaseType.COMBAT_BEGIN)) {
            int counters = second.getCounters(CounterEnumType.P1P1);
            if (counters >= 5) {
                var action = ManaLoopPilot.find(second, ApiType.AddTurn).copy(p);
                if (action.canPlay() && action.checkRestrictions(second, p)) {
                    savedValue = game.getPhaseHandler().getExtraTurnForPlayer(p);
                    expectedValue = counters / 5;
                    return start(pilot, action);
                }
            }
        }
        if (!pilot.isOwnMain()) return null;
        for (String name : permanentOrder()) {
            var card = hand.get(name);
            if (board.containsKey(name) || card == null || deployments.contains(name)) continue;
            var action = name.equals(recipe.second()) && mode == Mode.DRAW_DAMAGE
                    ? first == null ? null : pilot.castableFromHand(card, first) : pilot.castableFromHand(card, null);
            if (action == null || !action.getPayCosts().isOnlyManaCost()) return null;
            deployments.add(name);
            actionKind = ComboPilot.Kind.NATIVE_DEPLOY;
            return action;
        }
        if (started == turn || first == null) return null;
        switch (mode) {
            case COUNTER_TURN, STAFF_MANA, BLINK_MANA, FLICKER_MANA, UPKEEP_RECUR, GRAVE_DRAIN,
                    TAP_TREASURE, COMBAT_MANA, RIPPLE_COMBAT, CLONE_DAMAGE, TOKEN_COMBAT, SPELL_COPY, TOKEN_MANA, LAND_REPLAY,
                    ETB_PERSIST, ETB_BLINK, ESCAPE_STORM, EVOLVE_DRAIN -> { return null; }
            case TREASURE_WIN -> {
                if (treasures(p) >= 10) return null;
                int lands = p.getLandsInPlay().size();
                if (lands < 10) return null;
                var action = pilot.castableFromHand(visibleSecond, null);
                if (action != null && action.getApi() == ApiType.Token && action.getPayCosts().isOnlyManaCost()) {
                    savedValue = treasures(p);
                    expectedValue = lands;
                    return start(pilot, action);
                }
            }
            case COPY_DRAIN -> {
                if (!drainAllowed(p) || !eligibleOpponents(p) || maxLife(p) > MAX_COPIES + 1) return null;
                var action = pilot.castableFromHand(visibleSecond, ApiType.Discard, p);
                if (action != null && action.getPayCosts().isOnlyManaCost()) {
                    copyHost = visibleSecond.getId();
                    return start(pilot, action);
                }
            }
            case LIFE_FEEDBACK, DRAW_DAMAGE -> {
                if (second == null || !eligibleOpponents(p) || !drainAllowed(p)) return null;
                if (mode == Mode.DRAW_DAMAGE && (second.getEnchantingCard() != first || !p.canDraw()
                        || p.getCardsIn(ZoneType.Library).size() <= 2)) return null;
                for (var entry : hand.entrySet()) {
                    if (pilot.isPlanPiece(entry.getKey())) continue;
                    var card = entry.getValue();
                    SpellAbility starter = mode == Mode.LIFE_FEEDBACK
                            ? lifeStarter(pilot, card) : drawStarter(pilot, card);
                    if (starter != null) return start(pilot, starter);
                }
            }
        }
        return null;
    }

    private java.util.List<String> permanentOrder() {
        return switch (recipe.mode()) {
            case COPY_DRAIN, TREASURE_WIN -> java.util.List.of(recipe.first());
            default -> java.util.List.of(recipe.first(), recipe.second());
        };
    }

    private SpellAbility start(ComboPilot pilot, SpellAbility ability) {
        if (observer == null) {
            observer = pilot;
            pilot.getPlayer().getGame().subscribeToEvents(this);
        }
        started = turn;
        offeredId = ability.getId();
        actionKind = ComboPilot.Kind.NATIVE_OFFER;
        return ability;
    }

    @Override public Boolean confirmAction(ComboPilot pilot, SpellAbility ability) {
        if (recipe.mode() != Mode.COPY_DRAIN) return null;
        var p = pilot.getPlayer();
        refresh(p);
        var resolving = p.getGame().getStack().getResolvingAbility();
        if (copyHost == -1 || resolving == null || resolving.getHostCard().getId() != copyHost
                || resolving.getActivatingPlayer() != p || !chain(resolving)
                || !resolving.isTargeting(p) || (ability != resolving && ability != resolving.getSubAbility())) return null;
        var first = ManaLoopPilot.battlefield(p).get(recipe.first());
        boolean proceed = copies < MAX_COPIES && first != null && magecraft(first)
                && resolving.canTarget(p) && eligibleOpponents(p) && drainAllowed(p);
        if (proceed) copies++;
        return proceed;
    }

    @Override public Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) {
        if (recipe.mode() != Mode.DRAW_DAMAGE) return null;
        var p = pilot.getPlayer();
        refresh(p);
        var board = ManaLoopPilot.battlefield(p);
        var aura = board.get(recipe.second());
        var source = board.get(recipe.first());
        if (aura == null || source == null || aura.getEnchantingCard() != source || !shape(source, aura)
                || aura.getId() != ability.getHostCard().getId() || ability.getDecider() != p
                || ability.getApi() != ApiType.Draw || ability.getTrigger().getMode() != TriggerType.DamageDone) return null;
        long pendingDraws = java.util.stream.StreamSupport.stream(p.getGame().getStack().spliterator(), false)
                .map(entry -> entry.getSpellAbility()).filter(sa -> sa.getApi() == ApiType.Draw
                        && sa.getActivatingPlayer() == p && !sa.usesTargeting()
                        && "1".equals(sa.getParamOrDefault("NumCards", "1"))).count();
        boolean proceed = p.canDraw() && draws < MAX_DRAWS && p.getCardsIn(ZoneType.Library).size() > pendingDraws + 1
                && eligibleOpponents(p) && !disabled(p);
        if (proceed) draws++;
        return proceed;
    }

    @Subscribe public void resolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var stack = p.getGame().getStack();
        var resolving = stack.getResolvingAbility();
        if (event.hasFizzled() || resolving == null || resolving.getActivatingPlayer() != p
                || resolving.getId() != event.spell().getId()) return;
        if (ManaLoopEvidence.matches(resolving, offeredId)) {
            boolean payoff = switch (recipe.mode()) {
                case COUNTER_TURN -> p.getGame().getPhaseHandler().getExtraTurnForPlayer(p) >= savedValue + expectedValue;
                case TREASURE_WIN -> treasures(p) >= savedValue + expectedValue;
                default -> false;
            };
            if (payoff) observer.reportRecipe(plan().id(), ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED, resolving.getHostCard().getName());
        } else if (resolving.isTrigger()
                && ((recipe.mode() == Mode.LIFE_FEEDBACK && resolving.getApi() == ApiType.LoseLife
                && resolving.getHostCard().getName().equals(recipe.second()))
                || (recipe.mode() == Mode.COPY_DRAIN && resolving.getApi() == ApiType.LoseLife
                && resolving.getHostCard().getName().equals(recipe.first())))) {
            observer.reportRecipe(plan().id(), ComboPilot.Kind.NATIVE_PROGRESS, resolving.getHostCard().getName());
        }
    }

    private boolean shape(Card first, Card second) {
        return switch (recipe.mode()) {
            case STAFF_MANA, BLINK_MANA, FLICKER_MANA, UPKEEP_RECUR, GRAVE_DRAIN, TAP_TREASURE,
                    COMBAT_MANA, RIPPLE_COMBAT, CLONE_DAMAGE, TOKEN_COMBAT, SPELL_COPY, TOKEN_MANA, LAND_REPLAY,
                    ETB_PERSIST, ETB_BLINK, ESCAPE_STORM, EVOLVE_DRAIN -> false;
            case LIFE_FEEDBACK -> trigger(first, TriggerType.LifeLost, ApiType.GainLife, "ValidPlayer", "Opponent")
                    && trigger(second, TriggerType.LifeGained, ApiType.LoseLife, "ValidPlayer", "You");
            case DRAW_DAMAGE -> trigger(first, TriggerType.Drawn, ApiType.DealDamage, "ValidCard", "Card.YouOwn")
                    && second.isAura() && trigger(second, TriggerType.DamageDone, ApiType.Draw, "ValidSource", "Card.AttachedBy");
            case COPY_DRAIN -> magecraft(first) && second.getSpells().stream().anyMatch(NativePayoffLine::chain);
            case COUNTER_TURN -> {
                var ability = ManaLoopPilot.find(second, ApiType.AddTurn);
                yield trigger(first, TriggerType.Phase, ApiType.PutCounterAll, "Phase", "BeginCombat")
                        && ability != null && "You".equals(ability.getParam("Defined")) && ability.getSubAbility() == null
                        && "SVar$CostCountersRemoved/DivideEvenlyDown.5".equals(second.getSVar(ability.getParamOrDefault("NumTurns", "")));
            }
            case TREASURE_WIN -> first.getTriggers().stream().anyMatch(t -> matches(t, TriggerType.Phase, ApiType.WinsGame,
                    "Phase", "Upkeep") && "GE10".equals(t.getParam("PresentCompare")) && "Treasure.YouCtrl".equals(t.getParam("IsPresent")))
                    && second.getSpells().stream().anyMatch(sa -> sa.getApi() == ApiType.Token
                    && "You".equals(sa.getParam("TokenOwner")) && "c_a_treasure_sac".equals(sa.getParam("TokenScript"))
                    && "Count$Valid Land.YouCtrl".equals(second.getSVar(sa.getParamOrDefault("TokenAmount", ""))));
        };
    }

    private static boolean chain(SpellAbility ability) {
        var copy = ability.getSubAbility();
        return ability.getApi() == ApiType.Discard && "Player".equals(ability.getParam("ValidTgts"))
                && "2".equals(ability.getParam("NumCards")) && copy != null && copy.getApi() == ApiType.CopySpellAbility
                && "Parent".equals(copy.getParam("Defined")) && "TargetedPlayer".equals(copy.getParam("Controller"))
                && "True".equals(copy.getParam("Optional")) && copy.getSubAbility() == null;
    }

    private static boolean magecraft(Card first) {
        return first.getTriggers().stream().anyMatch(t -> matches(t, TriggerType.SpellCastOrCopy, ApiType.LoseLife,
                "ValidActivatingPlayer", "You") && "Player.Opponent".equals(t.getOverridingAbility().getParam("Defined"))
                && "1".equals(t.getOverridingAbility().getParam("LifeAmount")));
    }

    private static boolean trigger(Card card, TriggerType type, ApiType api, String param, String value) {
        return card.getTriggers().stream().anyMatch(t -> matches(t, type, api, param, value));
    }

    private static boolean matches(Trigger t, TriggerType type, ApiType api, String param, String value) {
        var effect = t.getOverridingAbility();
        return !t.isSuppressed() && t.getMode() == type && effect != null && effect.getApi() == api
                && value.equals(t.getParam(param));
    }

    private static SpellAbility lifeStarter(ComboPilot pilot, Card card) {
        var p = pilot.getPlayer();
        var action = pilot.castableFromHand(card, null);
        if (action != null && action.getApi() == ApiType.GainLife && action.getPayCosts().isOnlyManaCost()
                && "You".equals(action.getParamOrDefault("Defined", "You"))
                && positiveLiteral(action.getParam("LifeAmount"))) return action;
        return null;
    }

    private static SpellAbility drawStarter(ComboPilot pilot, Card card) {
        var action = pilot.castableFromHand(card, null);
        return action != null && action.getApi() == ApiType.Draw && action.getSubAbility() == null
                && action.getPayCosts().isOnlyManaCost() && "1".equals(action.getParamOrDefault("NumCards", "1"))
                && "You".equals(action.getParamOrDefault("Defined", "You")) ? action : null;
    }

    private static boolean positiveLiteral(String value) { return value != null && value.matches("[1-9][0-9]?"); }

    private static boolean disabled(Player p) {
        return p.getGame().getCardsIn(java.util.List.of(ZoneType.Battlefield, ZoneType.Command)).stream()
                .filter(c -> !c.isPhasedOut()).flatMap(c -> c.getStaticAbilities().stream())
                .anyMatch(a -> a.checkConditions(StaticAbilityMode.DisableTriggers));
    }

    private static boolean drainAllowed(Player p) {
        return p.canGainLife() && !disabled(p)
                && p.getGame().getCardsIn(java.util.List.of(ZoneType.Battlefield, ZoneType.Command)).stream()
                .filter(c -> !c.isPhasedOut()).flatMap(c -> c.getReplacementEffects().stream())
                .noneMatch(r -> !r.isSuppressed() && r.getMode() == ReplacementType.GainLife);
    }

    private static int maxLife(Player p) {
        return p.getOpponents().stream().filter(o -> !o.hasLost()).mapToInt(Player::getLife).max().orElse(0);
    }

    private static boolean eligibleOpponents(Player p) {
        return p.getOpponents().stream().filter(o -> !o.hasLost()).allMatch(o -> o.getLife() > 0
                && o.canLoseLife() && !o.cantLose() && !o.cantLoseForZeroOrLessLife());
    }

    private static int treasures(Player p) {
        return (int) p.getCardsIn(ZoneType.Battlefield).stream().filter(c -> !c.isPhasedOut()
                && c.getController() == p && c.getType().hasSubtype("Treasure")).count();
    }
}
