package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.ability.AbilityKey;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CounterEnumType;
import forge.game.event.GameEventSpellResolved;
import forge.game.keyword.Keyword;
import forge.game.replacement.ReplacementType;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.Collection;
import java.util.List;

/** Bind the exact native self-return interaction; end by declining or changing the optional target. */
final class EtbRepeatLine implements ComboLine {
    private final ComboPlan plan;
    private final boolean blink;
    private ComboPilot observer;
    private int turn = -1, leader = -1, repeat = -1, mix = -1, attempts, confirmed, armedSpell = -1;
    private long previousTimestamp = -1;
    private boolean offered;

    EtbRepeatLine(ComboPlan plan, boolean blink) { this.plan = plan; this.blink = blink; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.getApi() == ApiType.ChangeZone ? ComboPilot.Kind.NATIVE_OFFER : ComboPilot.Kind.NATIVE_DEPLOY;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        if (turn != game.getPhaseHandler().getTurn()) {
            turn = game.getPhaseHandler().getTurn();
            attempts = confirmed = 0;
            offered = false;
            armedSpell = -1;
        }
        var stack = game.getStack();
        if (!pilot.isOwnMain() || !stack.isEmpty() || stack.isFrozen() || stack.hasSimultaneousStackEntries() || offered) return null;
        var board = ManaLoopPilot.battlefield(p);
        var hand = ManaLoopAssembly.hand(p);
        var source = board.get(name(0));
        var creature = board.get(name(1));
        var support = board.get(name(2));
        var last = hand.get(name(2));
        if (blink) {
            if (last == null) return null;
            if (source == null && creature != null && guardian(creature)) {
                var card = hand.getOrDefault(name(0), p.getCardsIn(ZoneType.Command).stream()
                        .filter(c -> c.getName().equals(name(0))).findFirst().orElse(null));
                if (card == null || !abdel(card)) return null;
                var ability = pilot.castableFromHand(card, null);
                if (ability == null) return null;
                leader = card.getId();
                repeat = creature.getId();
                mix = last.getId();
                watch(pilot);
                return ability;
            }
            if (source == null || !abdel(source)) return null;
            var exiled = source.getExiledCards().stream()
                    .filter(c -> c.isInZone(ZoneType.Exile) && c.getName().equals(name(1)) && c.getOwner() == p && guardian(c))
                    .findFirst().orElse(null);
            if (exiled == null) return null;
            var action = pilot.castableFromHand(last, ApiType.ChangeZone, source);
            if (action == null || !"Creature.YouCtrl".equals(action.getParam("ValidTgts")) || !blinkShape(action)) return null;
            leader = source.getId();
            repeat = exiled.getId();
            mix = last.getId();
            watch(pilot);
            armedSpell = action.getId();
            offered = true;
            return action;
        }
        if (source == null || !destroyTrigger(source)) return null;
        var bird = hand.get(name(1));
        if (bird == null || !bird.getType().hasCreatureType("Scarecrow") || !source.isBlack()) return null;
        if (support == null && last != null && mimic(last)) {
            var ability = pilot.castableFromHand(last, null);
            if (ability == null) return null;
            leader = source.getId();
            repeat = bird.getId();
            mix = last.getId();
            watch(pilot);
            return ability;
        }
        if (support == null || !mimic(support) || !"Scarecrow".equals(support.getChosenType())) return null;
        var ability = pilot.castableFromHand(bird, null);
        if (ability == null || !ability.getPayCosts().isOnlyManaCost()) return null;
        leader = source.getId();
        repeat = bird.getId();
        mix = support.getId();
        watch(pilot);
        armedSpell = ability.getId();
        offered = true;
        return ability;
    }

    String type(SpellAbility ability, Collection<String> choices) {
        return !blink && mix >= 0 && ability.getHostCard().getId() == mix && ability.getApi() == ApiType.ChooseType
                && "Creature".equals(ability.getParam("Type")) && choices.contains("Scarecrow") ? "Scarecrow" : null;
    }

    List<Card> exile(ComboPilot pilot, SpellAbility ability, CardCollection choices, ZoneType destination, List<ZoneType> origin, int min) {
        if (!blink || leader < 0 || ability.getHostCard().getId() != leader || ability.getApi() != ApiType.ChangeZone
                || !"UntilHostLeavesPlay".equals(ability.getParam("Duration")) || destination != ZoneType.Exile
                || !origin.equals(List.of(ZoneType.Battlefield)) || min > 0
                || ability.getActivatingPlayer() != pilot.getPlayer()) return null;
        if (offered && attempts >= 4) return List.of();
        return choices.stream().filter(c -> c.getId() == repeat && c.getOwner() == pilot.getPlayer())
                .limit(1).toList();
    }

    boolean bindTrigger(ComboPilot pilot, SpellAbility ability) {
        var p = pilot.getPlayer();
        if (!offered || armedSpell < 0 || !ability.isTrigger() || ability.getActivatingPlayer() != p) return false;
        if (blink && ability.getHostCard().getId() == repeat && guardian(ability.getHostCard())
                && ability.getApi() == ApiType.ChangeZone && blinkShape(ability)) {
            var source = own(pilot, leader);
            return source != null && target(ability, source);
        }
        if (blink || ability.getHostCard().getId() != leader || ability.getApi() != ApiType.Destroy
                || !destroyTrigger(ability.getHostCard()) || attempts >= 4
                || !(ability.getTriggeringObject(AbilityKey.Card) instanceof Card entry) || entry.getId() != repeat) return false;
        var creature = own(pilot, repeat);
        var support = own(pilot, mix);
        if (creature == null || support == null || !"Scarecrow".equals(support.getChosenType())
                || !creature.hasKeyword(Keyword.PERSIST) || creature.getCounters(CounterEnumType.M1M1) != 0
                || creature.hasKeyword(Keyword.INDESTRUCTIBLE) || !target(ability, creature)) return false;
        previousTimestamp = creature.getGameTimestamp();
        attempts++;
        return true;
    }

    @Override public Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) {
        if (!blink || !offered || ability.getHostCard().getId() != repeat || ability.getApi() != ApiType.ChangeZone
                || !blinkShape(ability) || ability.getDecider() != pilot.getPlayer()) return null;
        var target = own(pilot, leader);
        if (target == null || !ability.isTargeting(target) || attempts >= 4
                || target.getExiledCards().stream().noneMatch(c -> c.getId() == repeat && c.isInZone(ZoneType.Exile))) return false;
        attempts++;
        return true;
    }

    @Subscribe public void resolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var ability = p.getGame().getStack().getResolvingAbility();
        if (!offered || event.hasFizzled() || ability == null || ability.getId() != event.spell().getId()
                || ability.getActivatingPlayer() != p || !ability.isTrigger() || attempts <= confirmed) return;
        if (blink && ability.getHostCard().getId() == leader && ability.getApi() == ApiType.ChangeZone
                && p.getCreaturesInPlay().stream().anyMatch(c -> c.isToken() && c.getName().startsWith("Soldier"))) {
            confirmed = attempts;
        } else if (!blink && ability.getHostCard().getId() == repeat && ability.getTrigger().isKeyword(Keyword.PERSIST)) {
            var creature = own(observer, repeat);
            if (creature == null || creature.getGameTimestamp() == previousTimestamp) return;
            confirmed = attempts;
        } else return;
        observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(1));
    }

    private void watch(ComboPilot pilot) {
        if (observer == null) { observer = pilot; pilot.getPlayer().getGame().subscribeToEvents(this); }
    }
    private static Card own(ComboPilot pilot, int id) {
        var p = pilot.getPlayer();
        return p.getCardsIn(ZoneType.Battlefield).stream().filter(c -> c.getId() == id && c.getController() == p && !c.isPhasedOut())
                .findFirst().orElse(null);
    }
    private static boolean target(SpellAbility ability, Card card) {
        if (!ability.canTarget(card)) return false;
        ability.resetTargets();
        ability.getTargets().add(card);
        return ability.isTargetNumberValid();
    }
    private static boolean destroyTrigger(Card card) {
        return card.getTriggers().stream().anyMatch(t -> !t.isSuppressed() && t.getMode() == TriggerType.ChangesZone
                && "Scarecrow.Other+YouCtrl".equals(t.getParam("ValidCard")) && t.getOverridingAbility() != null
                && t.getOverridingAbility().getApi() == ApiType.Destroy && t.getOverridingAbility().getSubAbility() == null);
    }
    private static boolean mimic(Card card) {
        return card.getReplacementEffects().stream().anyMatch(r -> !r.isSuppressed() && r.getMode() == ReplacementType.Moved
                && r.getOverridingAbility() != null && r.getOverridingAbility().getApi() == ApiType.PutCounter
                && "P1P1".equals(r.getOverridingAbility().getParam("CounterType")));
    }
    private static boolean guardian(Card card) {
        return card.getTriggers().stream().anyMatch(t -> !t.isSuppressed() && t.getMode() == TriggerType.ChangesZone
                && "Card.Self".equals(t.getParam("ValidCard")) && "You".equals(t.getParam("OptionalDecider"))
                && t.getOverridingAbility() != null && blinkShape(t.getOverridingAbility()));
    }
    private static boolean abdel(Card card) {
        return card.getTriggers().stream().anyMatch(t -> !t.isSuppressed() && t.getMode() == TriggerType.ChangesZone
                && "Card.Self".equals(t.getParam("ValidCard")) && t.getOverridingAbility() != null
                && "UntilHostLeavesPlay".equals(t.getOverridingAbility().getParam("Duration")));
    }
    private static boolean blinkShape(SpellAbility ability) {
        return "Battlefield".equals(ability.getParam("Origin")) && "Exile".equals(ability.getParam("Destination"))
                && ability.getSubAbility() != null && ability.getSubAbility().getApi() == ApiType.ChangeZone
                && "Battlefield".equals(ability.getSubAbility().getParam("Destination"));
    }
    private String name(int i) { return plan.pieces().get(i).name(); }
}
