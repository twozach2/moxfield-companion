package companion.forgepilot;

import forge.card.ColorSet;
import forge.card.MagicColor;
import forge.game.ability.AbilityUtils;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.Map;
import java.util.Set;

/** Close the producer/Staff two-untap cycle, then spend the earned mana on a bounded draw. */
final class StaffManaLine implements ComboLine {
    private static final int CYCLES = 2;
    private static final int GREEN = 4;
    private final ComboPlan plan;
    private final Set<String> deployments = new java.util.HashSet<>();
    private int turn = -1;
    private int stage;
    private int complete;
    private int before;
    private int gain;
    private int tapId = -1;
    private int waiting = -1;
    private int library;
    private Card producer;
    private Card staff;
    private long producerStamp;
    private long staffStamp;
    private boolean stopped;

    StaffManaLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        if (ability.isSpell()) return ComboPilot.Kind.NATIVE_DEPLOY;
        return switch (ability.getApi()) {
            case Mana -> ComboPilot.Kind.LOOP_TAP;
            case Draw -> ComboPilot.Kind.LOOP_PAYOFF;
            default -> ComboPilot.Kind.LOOP_UNTAP;
        };
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        int now = game.getPhaseHandler().getTurn();
        if (turn != now) {
            turn = now;
            stage = complete = 0;
            waiting = tapId = -1;
            stopped = false;
            deployments.clear();
        }
        if (!pilot.isOwnMain()) {
            if (stage != 0 || complete > 0) stopped = true;
            return null;
        }
        var stack = game.getStack();
        if (stopped || stack.isFrozen() || stack.hasSimultaneousStackEntries()) return null;
        if (!stack.isEmpty()) {
            if (stage > 0 && (stack.size() != 1 || !ManaLoopEvidence.matches(stack.peekAbility(), waiting))) stopped = true;
            return null;
        }
        var board = ManaLoopPilot.battlefield(p);
        var source = board.get(plan.pieces().get(0).name());
        var outlet = board.get(plan.pieces().get(1).name());
        if (complete == 0 && stage == 0) {
            if (source == null || outlet == null) return deploy(pilot, board);
            producer = source;
            producerStamp = source.getGameTimestamp();
            staff = outlet;
            staffStamp = outlet.getGameTimestamp();
        }
        var pool = ManaBudget.pool(p);
        if (source != producer || outlet != staff || source == null || outlet == null
                || source.getGameTimestamp() != producerStamp || outlet.getGameTimestamp() != staffStamp
                || pool == null || pool.units().stream().mapToInt(Integer::intValue).sum() != pool.units().get(GREEN)) {
            stopped = stage > 0 || complete > 0;
            return null;
        }
        int available = pool.units().get(GREEN);
        SpellAbility action;
        switch (stage) {
            case 0 -> {
                var tap = mana(source, p);
                if (tap == null || outlet.isTapped() || source.isTapped() || !p.canDraw()
                        || p.getCardsIn(ZoneType.Library).size() <= 1 || !tap.canPlay()
                        || !tap.checkRestrictions(source, p)) return null;
                int produced = AbilityUtils.calculateAmount(source, tap.getParam("Amount"), tap);
                if (produced < 5) return null;
                gain = produced;
                before = available;
                if (complete == CYCLES && available >= 5) return draw(p, available);
                if (complete > CYCLES) return null;
                stage = complete < CYCLES ? 1 : 4;
                tapId = tap.getId();
                action = tap;
            }
            case 1 -> {
                tapId = -1;
                if (available != before + gain || !source.isTapped() || outlet.isTapped()) return stop();
                action = untap(outlet, p, source, 3);
                if (action == null) return stop();
                stage = 2;
            }
            case 2 -> {
                if (available != before + gain - 3 || source.isTapped() || !outlet.isTapped()) return stop();
                action = untap(outlet, p, null, 1);
                if (action == null) return stop();
                stage = 3;
            }
            case 3 -> {
                if (available != before + gain - 4 || source.isTapped() || outlet.isTapped()) return stop();
                complete++;
                pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, staff.getName());
                stage = 0;
                return chooseAction(pilot);
            }
            case 4 -> {
                tapId = -1;
                if (available != before + gain || !source.isTapped() || outlet.isTapped()) return stop();
                return draw(p, available);
            }
            case 5 -> {
                if (outlet.isTapped() && available == before - 5 && p.getCardsIn(ZoneType.Library).size() == library - 1) {
                    pilot.reportRecipe(plan.id(), ComboPilot.Kind.LOOP_PAYOFF_RESOLVED, staff.getName());
                }
                return stop();
            }
            default -> throw new IllegalStateException("Unknown Staff step " + stage);
        }
        waiting = action.getId();
        return action;
    }

    private SpellAbility stop() {
        stopped = true;
        return null;
    }

    Map<Byte, Integer> manaChoice(SpellAbility ability, ColorSet colors, int amount) {
        return producer != null && ability.getHostCard().getId() == producer.getId()
                && ManaLoopEvidence.matches(ability, tapId) && colors.hasAnyColor(MagicColor.GREEN) && amount == gain
                ? Map.of(MagicColor.GREEN, amount) : null;
    }

    private SpellAbility draw(Player p, int available) {
        var original = ManaLoopPilot.find(staff, ApiType.Draw);
        var ability = original == null ? null : original.copy(p);
        if (ability == null || ability.getSubAbility() != null || ability.usesTargeting()
                || !p.canDraw() || p.getCardsIn(ZoneType.Library).size() <= 1 || available < 5
                || !generic(ability, p, 5, true)) return stop();
        before = available;
        library = p.getCardsIn(ZoneType.Library).size();
        waiting = ability.getId();
        stage = 5;
        return ability;
    }

    private static SpellAbility untap(Card staff, Player p, Card target, int amount) {
        for (var original : staff.getSpellAbilities()) {
            if (!ManaLoopPilot.simple(original, ApiType.Untap, Set.of("Defined", "ValidTgts"))
                    || original.usesTargeting() != (target != null)) continue;
            var ability = original.copy(p);
            if (target != null) {
                if (!"Creature".equals(ability.getParam("ValidTgts")) || !ability.canTarget(target)) continue;
                ability.getTargets().add(target);
                if (!ability.isTargetNumberValid()) continue;
            } else if (!"Self".equals(ability.getParamOrDefault("Defined", "Self"))) continue;
            if (generic(ability, p, amount, target != null)) return ability;
        }
        return null;
    }

    private static boolean generic(SpellAbility ability, Player p, int amount, boolean taps) {
        var price = ManaLoopPilot.ordinaryPrice(ability, p, taps);
        return price != null && price.exact().isEmpty() && price.generic() == amount && ability.getPayCosts().hasTapCost() == taps;
    }

    private static SpellAbility mana(Card card, Player p) {
        var ability = ManaLoopPilot.find(card, ApiType.Mana);
        if (!ManaLoopPilot.simple(ability, ApiType.Mana, Set.of("Produced", "Amount")) || !ability.isManaAbility()
                || ability.usesTargeting() || !ability.getPayCosts().hasTapCost() || ability.getPayCosts().getCostParts().size() != 1
                || !ability.getManaPart().getManaRestrictions().isEmpty() || !ability.getManaPart().getExtraManaRestriction().isEmpty()) return null;
        return switch (ability.getParamOrDefault("Produced", "")) {
            case "G" -> "Count$Valid Elf".equals(card.getSVar(ability.getParam("Amount"))) ? ability.copy(p) : null;
            case "Combo Any" -> "Count$Valid Creature.withDefender+YouCtrl".equals(card.getSVar(ability.getParam("Amount")))
                    ? ability.copy(p) : null;
            default -> null;
        };
    }

    private SpellAbility deploy(ComboPilot pilot, Map<String, Card> board) {
        var hand = ManaLoopAssembly.hand(pilot.getPlayer());
        if (!plan.pieces().stream().allMatch(piece -> hand.containsKey(piece.name()) || board.containsKey(piece.name()))) return null;
        for (var piece : plan.pieces()) {
            if (board.containsKey(piece.name()) || deployments.contains(piece.name())) continue;
            var action = pilot.castableFromHand(hand.get(piece.name()), null);
            if (action == null || !action.getPayCosts().isOnlyManaCost()) return null;
            deployments.add(piece.name());
            return action;
        }
        return null;
    }
}
