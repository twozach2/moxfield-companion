package companion.forgepilot;

import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.ability.AbilityKey;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Bank ordinary land mana, then verify real blink, land untap, and (if applicable) spell return. */
final class BlinkManaLine implements ComboLine {
    private record Land(Card card, SpellAbility ability, ManaBudget mana) {}
    private final ComboPlan plan;
    private final boolean flicker;
    private final Set<String> deployed = new java.util.HashSet<>();
    private int turn = -1;
    private int cycles;
    private int nextLand;
    private boolean stopped;
    private int waiting = -1;
    private List<Land> lands = List.of();
    private ManaBudget forecast;
    private int initialTotal;
    private Card drake;
    private long drakeTimestamp;
    private Card archaeomancer;
    private long archaeomancerTimestamp;
    private int spellId;

    BlinkManaLine(ComboPlan plan, boolean flicker) {
        this.plan = plan;
        this.flicker = flicker;
    }

    @Override public ComboPlan plan() { return plan; }

    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isManaAbility() ? ComboPilot.Kind.LOOP_TAP
                : ability.getApi() == ApiType.ChangeZone ? ComboPilot.Kind.NATIVE_OFFER : ComboPilot.Kind.NATIVE_DEPLOY;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        int current = game.getPhaseHandler().getTurn();
        if (current != turn) {
            turn = current;
            cycles = nextLand = 0;
            waiting = -1;
            lands = List.of();
            stopped = false;
            deployed.clear();
        }
        if (!pilot.isOwnMain()) {
            if (!lands.isEmpty()) stopped = true;
            return null;
        }
        var stack = game.getStack();
        if (stopped || stack.isFrozen() || stack.hasSimultaneousStackEntries()) return null;
        if (!stack.isEmpty()) {
            if (waiting >= 0) {
                for (var entry : stack) {
                    var ability = entry.getSpellAbility();
                    if (!ManaLoopEvidence.matches(ability, waiting) && !related(ability, p)) stopped = true;
                }
            }
            return null;
        }
        var board = ManaLoopPilot.battlefield(p);
        var hand = ManaLoopAssembly.hand(p);
        var source = board.get(name(0));
        var side = flicker ? board.get(name(1)) : source;
        var outlet = flicker ? hand.get(name(2)) : board.get(name(1));
        var pool = ManaBudget.pool(p);
        if (pool == null) return stop();
        if (waiting >= 0) {
            waiting = -1;
            boolean returned = source != null && source.getId() == drake.getId()
                    && source.getGameTimestamp() != drakeTimestamp;
            if (flicker) returned &= outlet != null && outlet.getId() == spellId && side != null
                    && side.getId() == archaeomancer.getId() && side.getGameTimestamp() != archaeomancerTimestamp;
            if (!returned || lands.stream().anyMatch(l -> l.card().isTapped() || !l.card().isInZone(ZoneType.Battlefield))
                    || total(pool) != initialTotal + lands.size() - 3) return stop();
            pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, drake.getName());
            cycles++;
            lands = List.of();
        }
        if (cycles == 2) return null;
        if (source == null || side == null || outlet == null) return lands.isEmpty() ? deploy(pilot, board, hand) : stop();
        if (!drakeShape(source) || (flicker && !returnShape(side)) || source.getOwner() != p
                || (flicker && side.getOwner() != p)) return stop();
        if (lands.isEmpty()) {
            var selected = new ArrayList<Land>();
            for (Card land : p.getLandsInPlay()) {
                var ability = ManaLoopPilot.find(land, ApiType.Mana);
                if (land.isTapped() || land.isSnow() || land.isPhasedOut() || land.getController() != p
                        || !ManaLoopPilot.simple(ability, ApiType.Mana, Set.of("Produced", "Amount", "Secondary"))
                        || !ability.getPayCosts().hasTapCost() || ability.getPayCosts().getCostParts().size() != 1
                        || !"1".equals(ability.getParamOrDefault("Amount", "1"))
                        || !ability.getManaPart().getManaRestrictions().isEmpty()
                        || !ability.getManaPart().getExtraManaRestriction().isEmpty()
                        || ability.getManaPart().isPersistentMana() || ability.getManaPart().isCombatMana()) continue;
                var mana = ManaBudget.produced(ability.getParamOrDefault("Produced", ""));
                if (mana == null) continue;
                var tap = ability.copy(p);
                if (tap.canPlay() && tap.checkRestrictions(land, p)) selected.add(new Land(land, tap, mana));
            }
            selected.sort(Comparator.<Land>comparingInt(l -> flicker && l.mana().units().get(1) == 1 ? 0 : 1)
                    .thenComparingInt(l -> l.card().getId()));
            if (selected.size() < 4 || (flicker && selected.get(0).mana().units().get(1) != 1)
                    || blink(pilot, outlet, source, side) == null) return null;
            initialTotal = total(pool);
            forecast = pool;
            nextLand = 0;
            lands = List.copyOf(selected.subList(0, Math.min(5, selected.size())));
            drake = source;
            archaeomancer = side;
            drakeTimestamp = source.getGameTimestamp();
            archaeomancerTimestamp = side.getGameTimestamp();
            spellId = outlet.getId();
        }
        if (!pool.equals(forecast) || source != drake || side != archaeomancer || outlet.getId() != spellId) return stop();
        if (nextLand < lands.size()) {
            var next = lands.get(nextLand++);
            if (!next.card().isInZone(ZoneType.Battlefield) || next.card().getController() != p
                    || !next.ability().canPlay() || !next.ability().checkRestrictions(next.card(), p)) return stop();
            forecast = forecast.plus(next.mana());
            return next.ability();
        }
        var action = blink(pilot, outlet, source, side);
        if (action == null) return stop();
        waiting = action.getId();
        return action;
    }

    @Override public Boolean chooseTargets(ComboPilot pilot, SpellAbility ability) {
        if (!flicker || waiting < 0 || archaeomancer == null || ability.getHostCard().getId() != archaeomancer.getId()
                || !ability.isTrigger() || ability.getApi() != ApiType.ChangeZone || !ability.usesTargeting()
                || !"Graveyard".equals(ability.getParam("Origin")) || !"Hand".equals(ability.getParam("Destination"))) return null;
        for (Card spell : pilot.getPlayer().getCardsIn(ZoneType.Graveyard)) {
            if (spell.getId() != spellId || !ability.canTarget(spell)) continue;
            ability.resetTargets();
            ability.getTargets().add(spell);
            return ability.isTargetNumberValid();
        }
        return null;
    }

    CardCollectionView chooseUntaps(ComboPilot pilot, CardCollectionView options, SpellAbility ability, int min, int max) {
        if (waiting < 0 || stopped || drake == null || ability.getHostCard().getId() != drake.getId()
                || ability.getApi() != ApiType.Untap || !"Land".equals(ability.getParam("UntapType"))
                || !"5".equals(ability.getParam("Amount")) || !drakeShape(ability.getHostCard())
                || pilot.getPlayer().getGame().getStack().getResolvingAbility() == null) return null;
        var chosen = new CardCollection();
        for (var land : lands) {
            if (options.contains(land.card()) && land.card().isTapped() && chosen.size() < max) chosen.add(land.card());
        }
        return chosen.size() >= min ? chosen : null;
    }

    boolean declineBlinkSurcharge(ComboPilot pilot, SpellAbility ability) {
        var active = pilot.getPlayer().getGame().getStack().getResolvingAbility();
        if (flicker || waiting < 0 || drake == null || ability.getHostCard().getId() != spellId
                || !(active instanceof WrappedAbility trigger) || trigger.getWrappedAbility() != ability
                || trigger.getTrigger().getMode() != TriggerType.ChangesZone
                || !"Creature.Other+YouCtrl".equals(trigger.getTrigger().getParam("ValidCard"))
                || ability.getApi() != ApiType.PutCounter
                || !"TriggeredCardLKICopy".equals(ability.getParam("Defined"))
                || !"P1P1".equals(ability.getParam("CounterType"))
                || ability.getSubAbility() != null) return false;
        return trigger.getTriggeringObject(AbilityKey.Card) instanceof Card entered && entered.getId() == drake.getId()
                && ability.getActivatingPlayer() == pilot.getPlayer();
    }

    private SpellAbility blink(ComboPilot pilot, Card outlet, Card source, Card side) {
        var p = pilot.getPlayer();
        if (flicker) {
            var sa = pilot.castableWithTargets(outlet, ApiType.ChangeZone, List.of(source, side));
            var cost = sa == null ? null : ManaLoopPilot.price(sa.getPayCosts(), false);
            return flickerShape(sa) && cost != null && cost.generic() == 2
                    && cost.exact().equals(ManaBudget.produced("U")) ? sa : null;
        }
        var original = ManaLoopPilot.find(outlet, ApiType.ChangeZone);
        if (!flickerShape(original) || !"Creature.Other+YouCtrl".equals(original.getParam("ValidTgts"))) return null;
        var sa = original.copy(p);
        if (!sa.canTarget(source)) return null;
        sa.getTargets().add(source);
        if (!sa.isTargetNumberValid()) return null;
        var price = ManaLoopPilot.ordinaryPrice(sa, p, false);
        return price != null && price.generic() == 3 && price.exact().isEmpty() && pilot.canPay(sa) ? sa : null;
    }

    private boolean related(SpellAbility ability, Player p) {
        if (!ability.isTrigger() || ability.getActivatingPlayer() != p) return false;
        int id = ability.getHostCard().getId();
        return (id == drake.getId() && ability.getApi() == ApiType.Untap)
                || (flicker && id == archaeomancer.getId() && ability.getApi() == ApiType.ChangeZone)
                || (!flicker && id == spellId && ability.getApi() == ApiType.PutCounter);
    }

    private SpellAbility deploy(ComboPilot pilot, Map<String, Card> board, Map<String, Card> hand) {
        if (plan.pieces().stream().anyMatch(piece -> !board.containsKey(piece.name()) && !hand.containsKey(piece.name()))) return null;
        for (int i = 1; i >= 0; i--) {
            String name = name(i);
            if (board.containsKey(name) || deployed.contains(name)) continue;
            var sa = pilot.castableFromHand(hand.get(name), null);
            if (sa == null || !sa.getPayCosts().isOnlyManaCost()) return null;
            deployed.add(name);
            return sa;
        }
        return null;
    }

    private String name(int i) { return plan.pieces().get(i).name(); }
    private SpellAbility stop() { stopped = true; return null; }
    private static int total(ManaBudget pool) { return pool.units().stream().mapToInt(Integer::intValue).sum(); }

    private static boolean flickerShape(SpellAbility sa) {
        if (sa == null || !sa.usesTargeting() || !"Battlefield".equals(sa.getParam("Origin"))
                || !"Exile".equals(sa.getParam("Destination"))) return false;
        var back = sa.getSubAbility();
        return back != null && back.getApi() == ApiType.ChangeZone && "Remembered".equals(back.getParam("Defined"))
                && "Battlefield".equals(back.getParam("Destination")) && !back.usesTargeting();
    }

    private static boolean drakeShape(Card drake) {
        return drake.getTriggers().stream().anyMatch(t -> {
            var sa = t.getOverridingAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.ChangesZone && "Card.Self".equals(t.getParam("ValidCard"))
                    && "Battlefield".equals(t.getParam("Destination")) && sa != null && sa.getApi() == ApiType.Untap
                    && "Land".equals(sa.getParam("UntapType")) && "5".equals(sa.getParam("Amount")) && sa.getSubAbility() == null;
        });
    }

    private static boolean returnShape(Card card) {
        return card.getTriggers().stream().anyMatch(t -> {
            var sa = t.getOverridingAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.ChangesZone && "Card.Self".equals(t.getParam("ValidCard"))
                    && "Battlefield".equals(t.getParam("Destination")) && sa != null && sa.getApi() == ApiType.ChangeZone
                    && "Graveyard".equals(sa.getParam("Origin")) && "Hand".equals(sa.getParam("Destination"))
                    && sa.usesTargeting() && sa.getSubAbility() == null;
        });
    }
}
