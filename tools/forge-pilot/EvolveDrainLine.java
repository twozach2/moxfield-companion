package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.ability.AbilityKey;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.card.CardCollection;
import forge.game.card.CardCollectionView;
import forge.game.card.CounterEnumType;
import forge.game.event.GameEventSpellResolved;
import forge.game.keyword.Keyword;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;

import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Put the negative counter on Oak before evolve or the waiting Squirrel resolves. */
final class EvolveDrainLine implements ComboLine, ScopedSacrifice {
    private final ComboPlan plan;
    private final Set<String> deployed = new java.util.HashSet<>();
    private ComboPilot observer;
    private int turn = -1, attempts, oakId = -1, outletId = -1, drainId = -1, scheduledTrigger = -1, offered = -1;
    private Card fodder;
    private long timestamp;
    private boolean selected;
    private boolean resolved;
    private boolean drained;
    private int life, library;
    private List<Map.Entry<Player, Integer>> opponents = List.of();

    EvolveDrainLine(ComboPlan plan) { this.plan = plan; }
    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) {
        return ability.isSpell() ? ComboPilot.Kind.NATIVE_DEPLOY : ComboPilot.Kind.SAC_DRAIN_OFFER;
    }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        var stack = game.getStack();
        if (turn != game.getPhaseHandler().getTurn()) {
            turn = game.getPhaseHandler().getTurn();
            attempts = 0;
            oakId = outletId = drainId = scheduledTrigger = offered = -1;
            deployed.clear();
        }
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries() || attempts >= 48
                || !SacDrainLine.hasResources(p)) return null;
        var board = ManaLoopPilot.battlefield(p);
        var hand = ManaLoopAssembly.hand(p);
        var outlet = board.get(name(0));
        var oak = board.get(name(1));
        var drain = board.get(name(2));
        if (outlet == null || oak == null || drain == null) {
            if (!stack.isEmpty() || plan.pieces().stream().anyMatch(piece -> !board.containsKey(piece.name()) && !hand.containsKey(piece.name()))
                    || p.getCreaturesInPlay().stream().filter(c -> expendable(c, pilot)).count() < 2) return null;
            for (int i : List.of(2, 1, 0)) {
                if (board.containsKey(name(i)) || deployed.contains(name(i))) continue;
                var action = pilot.castableFromHand(hand.get(name(i)), null);
                if (action == null || !action.getPayCosts().isOnlyManaCost()) return null;
                deployed.add(name(i));
                return action;
            }
            return null;
        }
        if (stack.size() != 1 || oak.getNetPower() != 1 || oak.getNetToughness() < 2
                || oak.getCounters(CounterEnumType.P1P1) != 0 || oak.getCounters(CounterEnumType.M1M1) != 0
                || !oak.hasKeyword(Keyword.EVOLVE) || SacDrainLine.drainTrigger(drain) == null
                || !oak.canReceiveCounters(CounterEnumType.M1M1, Map.of())) return null;
        var trigger = stack.peekAbility();
        if (trigger.getId() == scheduledTrigger || trigger.getHostCard().getId() != oak.getId()
                || trigger.getActivatingPlayer() != p || !trigger.isTrigger() || trigger.getTrigger() == null) return null;
        if (attempts == 0) {
            if (!trigger.getTrigger().isKeyword(Keyword.EVOLVE) || !(trigger.getTriggeringObject(AbilityKey.Card) instanceof Card c)
                    || c.getId() != outlet.getId() || p.getCreaturesInPlay().stream().filter(c2 -> expendable(c2, pilot)).count() < 2) return null;
        } else {
            if (!resolved || !drained || !squirrelTrigger(trigger) || outlet.getId() != outletId
                    || oak.getId() != oakId || drain.getId() != drainId || p.getLife() != life) return null;
        }
        var original = SacDrainLine.activation(outlet);
        if (original == null) return null;
        var ability = original.copy(p);
        if (!ability.canTarget(oak) || !ability.canPlay() || !ability.checkRestrictions(outlet, p)
                || !p.canPayLife(1, false, ability) || !SacDrainLine.quotedCost(ability, p)) return null;
        ability.getTargets().add(oak);
        if (!ability.isTargetNumberValid()) return null;
        var candidate = p.getCreaturesInPlay().stream().filter(c -> expendable(c, pilot) && c.canBeSacrificedBy(ability, false))
                .min(Comparator.comparing((Card c) -> !c.isToken()).thenComparingInt(Card::getId)).orElse(null);
        if (candidate == null) return null;
        if (observer == null) { observer = pilot; game.subscribeToEvents(this); }
        if (attempts > 0) pilot.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(1));
        attempts++;
        scheduledTrigger = trigger.getId();
        outletId = outlet.getId();
        oakId = oak.getId();
        drainId = drain.getId();
        fodder = candidate;
        timestamp = candidate.getGameTimestamp();
        life = p.getLife();
        library = p.getCardsIn(ZoneType.Library).size();
        opponents = p.getOpponents().stream().filter(o -> !o.hasLost() && o.canLoseLife()).map(o -> Map.entry(o, o.getLife())).toList();
        offered = ability.getId();
        selected = resolved = drained = false;
        return ability;
    }

    @Override public boolean ownsPayment(SpellAbility ability) { return ManaLoopEvidence.matches(ability, offered); }
    @Override public boolean awaitingPayment() { return offered >= 0 && !selected; }
    @Override public CardCollectionView selectSacrifice(Player player, SpellAbility ability, String type, boolean effect,
                                                         int count, CardCollectionView excluded) {
        if (!awaitingPayment() || effect || count != 1 || !"Creature.Other".equals(type) || ability.getActivatingPlayer() != player
                || !expendable(fodder, observer) || fodder.getGameTimestamp() != timestamp
                || excluded.contains(fodder) || !fodder.canBeSacrificedBy(ability, false)) return null;
        selected = true;
        return new CardCollection(fodder);
    }

    @Override public Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) {
        if (oakId < 0 || ability.getHostCard().getId() != oakId || !squirrelTrigger(ability)
                || ability.getDecider() != pilot.getPlayer()) return null;
        // Allow the normal token even when the guided repetition has exhausted its budget.
        return true;
    }

    @Subscribe public void spellResolved(GameEventSpellResolved event) {
        if (!selected || offered < 0 || event.hasFizzled()) return;
        var p = observer.getPlayer();
        var sa = p.getGame().getStack().getResolvingAbility();
        if (sa == null || sa.getId() != event.spell().getId() || sa.getActivatingPlayer() != p) return;
        if (ownsPayment(sa)) {
            resolved = p.getCardsIn(ZoneType.Library).size() == library - 1;
        } else if (!drained && sa.isTrigger() && sa.getHostCard().getId() == drainId && sa.getApi() == ApiType.LoseLife
                && sa.getTriggeringObject(AbilityKey.Card) instanceof Card c && c.getId() == fodder.getId()
                && p.getLife() == life && opponents.stream().allMatch(o -> o.getKey().getLife() == o.getValue() - 1)) {
            drained = true;
            observer.reportRecipe(plan.id(), ComboPilot.Kind.SAC_DRAIN_RESOLVED, name(2));
        }
    }

    private static boolean squirrelTrigger(SpellAbility ability) {
        return ability.getTrigger() != null && ability.getTrigger().getMode() == TriggerType.CounterAddedOnce
                && "P1P1".equals(ability.getTrigger().getParam("CounterType"))
                && "Card.Self".equals(ability.getTrigger().getParam("ValidCard"))
                && ability.getApi() == ApiType.Token && "You".equals(ability.getParam("TokenOwner"))
                && "g_1_1_squirrel".equals(ability.getParam("TokenScript")) && ability.getSubAbility() == null;
    }

    private static boolean expendable(Card c, ComboPilot pilot) {
        return c.isInZone(ZoneType.Battlefield) && c.isCreature() && c.getController() == pilot.getPlayer()
                && !c.isCommander() && !c.isFaceDown() && !c.isPhasedOut() && !pilot.isPlanPiece(c.getName());
    }

    private String name(int i) { return plan.pieces().get(i).name(); }
}
