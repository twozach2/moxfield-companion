package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.GameEntity;
import forge.game.ability.ApiType;
import forge.game.card.Card;
import forge.game.event.GameEventPlayerDamaged;
import forge.game.event.GameEventSpellResolved;
import forge.game.keyword.Keyword;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.TriggerType;
import forge.game.trigger.WrappedAbility;
import forge.game.zone.ZoneType;
import forge.util.collect.FCollectionView;

import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Start the finite tribal or first-spell strategy; keep reveals, combat and random targets native. */
final class FiniteStrategyLine implements ComboLine {
    private final ComboPlan plan;
    private final boolean rats;
    private final Set<String> attempted = new HashSet<>();
    private ComboPilot observer;
    private int turn = -1;
    private int leaderId = -1;
    private int cloneId = -1;
    private int rippleCasts;
    private int bankedRats;
    private int verifiedPumpTurn = -1;
    private int expectedDamage;
    private boolean rippleStarted;
    private ComboPilot.Kind kind;

    FiniteStrategyLine(ComboPlan plan, boolean rats) {
        this.plan = plan;
        this.rats = rats;
    }

    @Override public ComboPlan plan() { return plan; }
    @Override public ComboPilot.Kind actionKind(SpellAbility ability) { return kind; }

    @Override public SpellAbility chooseAction(ComboPilot pilot) {
        var p = pilot.getPlayer();
        var game = p.getGame();
        if (game.getPhaseHandler().getTurn() != turn) {
            turn = game.getPhaseHandler().getTurn();
            attempted.clear();
            expectedDamage = 0;
        }
        var stack = game.getStack();
        if (!pilot.isOwnMain() || stack.isFrozen() || stack.hasSimultaneousStackEntries() || !stack.isEmpty()) return null;
        var board = ManaLoopPilot.battlefield(p);
        var hand = ManaLoopAssembly.hand(p);
        var command = p.getCardsIn(ZoneType.Command);
        Card leader = board.get(name(0));
        if (!rats && leader != null && leader.getId() == cloneId) {
            leader = p.getCardsIn(ZoneType.Battlefield).stream()
                    .filter(c -> c.getId() == leaderId && c.getController() == p && !c.isPhasedOut()).findFirst().orElse(null);
        }
        Card support = board.get(name(rats ? 1 : 2));
        if (leader == null || support == null) {
            for (int i : rats ? List.of(1, 0) : List.of(0, 2)) {
                String desired = name(i);
                if (board.containsKey(desired) || attempted.contains(desired)) continue;
                Card card = hand.get(desired);
                if (card == null) card = command.stream().filter(c -> c.getName().equals(desired)).findFirst().orElse(null);
                if (card == null) continue;
                if (plan.pieces().stream().anyMatch(piece -> !board.containsKey(piece.name()) && !hand.containsKey(piece.name())
                        && command.stream().noneMatch(c -> c.getName().equals(piece.name())))) return null;
                return deploy(pilot, card);
            }
            return null;
        }
        if (rats) {
            if (!ratPump(leader) || !rippleSource(support) || rippleStarted || p.getCardsIn(ZoneType.Library).size() < 4) return null;
            var seed = hand.get(name(2));
            if (seed == null || !seed.isCreature() || !seed.getType().hasCreatureType("Rat")) return null;
            var spell = pilot.castableFromHand(seed, null);
            if (spell == null || !spell.getPayCosts().isOnlyManaCost()) return null;
            leaderId = leader.getId();
            watch(pilot);
            rippleStarted = true;
            bankedRats = ratCount(pilot);
            kind = ComboPilot.Kind.NATIVE_OFFER;
            return spell;
        }
        if (!firstSpellDamage(leader) || !tripleDamage(support)) return null;
        leaderId = leader.getId();
        var clone = p.getCardsIn(ZoneType.Battlefield).stream().filter(c -> c.getId() == cloneId
                && c.getController() == p && !c.isPhasedOut() && firstSpellDamage(c)).findFirst().orElse(null);
        if (clone == null) {
            var card = hand.getOrDefault(name(1), command.stream().filter(c -> c.getName().equals(name(1))).findFirst().orElse(null));
            if (card == null || attempted.contains(name(1)) || !cloneShape(card)) return null;
            var spell = deploy(pilot, card);
            if (spell != null) {
                cloneId = card.getId();
                watch(pilot);
            }
            return spell;
        }
        if (expectedDamage != 0 || game.getStack().getSpellsCastThisTurn().stream().anyMatch(sa -> sa.getActivatingPlayer() == p)) return null;
        for (var candidate : hand.values().stream().filter(c -> !pilot.isPlanPiece(c.getName()) && c.isPermanent()
                && !c.isLand() && c.getCMC() >= 3).sorted(Comparator.<Card>comparingInt(Card::getCMC).reversed()
                .thenComparingInt(Card::getId)).toList()) {
            var spell = pilot.castableFromHand(candidate, null);
            if (spell == null || !spell.getPayCosts().isOnlyManaCost()) continue;
            expectedDamage = 3 * candidate.getCMC();
            kind = ComboPilot.Kind.NATIVE_OFFER;
            return spell;
        }
        return null;
    }

    private void watch(ComboPilot pilot) {
        if (observer == null) {
            observer = pilot;
            pilot.getPlayer().getGame().subscribeToEvents(this);
        }
    }

    private SpellAbility deploy(ComboPilot pilot, Card card) {
        var spell = pilot.castableFromHand(card, null);
        if (spell == null || !spell.getPayCosts().isOnlyManaCost()) return null;
        attempted.add(card.getName());
        kind = ComboPilot.Kind.NATIVE_DEPLOY;
        return spell;
    }

    <T extends GameEntity> T cloneChoice(ComboPilot pilot, FCollectionView<T> choices, SpellAbility ability) {
        if (rats || cloneId < 0 || ability.getHostCard().getId() != cloneId || ability.getApi() != ApiType.Clone
                || ability.getActivatingPlayer() != pilot.getPlayer() || !"Creature.YouCtrl+Other".equals(ability.getParam("Choices"))) return null;
        return choices.stream().filter(c -> c instanceof Card target && target.getId() == leaderId && firstSpellDamage(target))
                .findFirst().orElse(null);
    }

    @Override public Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) {
        if (!rats || !rippleStarted || !ability.getHostCard().getName().equals(name(2))
                || ability.getDecider() != pilot.getPlayer() || !ability.isKeyword(Keyword.RIPPLE)) return null;
        return rippleCasts < 32 && pilot.getPlayer().getCardsIn(ZoneType.Library).size() > 1;
    }

    @Subscribe public void resolved(GameEventSpellResolved event) {
        var p = observer.getPlayer();
        var current = p.getGame().getStack().getResolvingAbility();
        if (!rats || !rippleStarted || event.hasFizzled() || current == null
                || current.getId() != event.spell().getId() || current.getActivatingPlayer() != p) return;
        if (current.isSpell() && current.getHostCard().getName().equals(name(2))) {
            if (ratCount(observer) > bankedRats) {
                if (rippleCasts++ > 0) observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PROGRESS, name(2));
                bankedRats = ratCount(observer);
            }
        } else if (current.getHostCard().getId() == leaderId && current.getApi() == ApiType.PumpAll
                && current.isTrigger() && current.getTrigger().getMode() == TriggerType.Attacks) {
            verifiedPumpTurn = p.getGame().getPhaseHandler().getTurn();
        }
    }

    @Subscribe public void damage(GameEventPlayerDamaged event) {
        var p = observer.getPlayer();
        if (event.target().getId() == p.getId() || event.amount() <= 0 || event.source().getController().getId() != p.getId()) return;
        if (rats) {
            if (event.combat() && event.source().getName().equals(name(2)) && rippleCasts >= 2
                    && verifiedPumpTurn == p.getGame().getPhaseHandler().getTurn()) {
                observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED, name(0));
            }
        } else {
            var resolving = p.getGame().getStack().getResolvingAbility();
            if (!event.combat() && event.amount() == expectedDamage && resolving != null && resolving.isTrigger()
                    && resolving.getApi() == ApiType.ChoosePlayer && "True".equals(resolving.getParam("Random"))
                    && resolving.getHostCard().getId() == event.source().getId()
                    && (event.source().getId() == leaderId || event.source().getId() == cloneId)) {
                observer.reportRecipe(plan.id(), ComboPilot.Kind.NATIVE_PAYOFF_RESOLVED, event.source().getName());
            }
        }
    }

    private static boolean ratPump(Card leader) {
        return leader.getTriggers().stream().anyMatch(t -> !t.isSuppressed() && t.getMode() == TriggerType.Attacks
                && t.getOverridingAbility().getApi() == ApiType.PumpAll
                && "Rat.StrictlyOther+YouCtrl".equals(t.getOverridingAbility().getParam("ValidCards")));
    }

    private static boolean rippleSource(Card source) {
        return source.getStaticAbilities().stream().anyMatch(s -> !s.isSuppressed()
                && "Ripple:4".equals(s.getParam("AddKeyword")) && "Stack".equals(s.getParam("AffectedZone"))
                && "Card.YouCtrl+wasCast".equals(s.getParam("Affected")));
    }
    private static int ratCount(ComboPilot pilot) {
        var p = pilot.getPlayer();
        return (int) p.getCreaturesInPlay().stream().filter(c -> c.getController() == p && !c.isPhasedOut()
                && c.getType().hasCreatureType("Rat")).count();
    }

    private static boolean firstSpellDamage(Card card) {
        return card.getTriggers().stream().anyMatch(t -> {
            var sa = t.getOverridingAbility();
            var damage = sa == null ? null : sa.getSubAbility();
            return !t.isSuppressed() && t.getMode() == TriggerType.SpellCast && "You".equals(t.getParam("ValidActivatingPlayer"))
                    && "EQ1".equals(t.getParam("ActivatorThisTurnCast")) && sa != null && sa.getApi() == ApiType.ChoosePlayer
                    && "True".equals(sa.getParam("Random")) && "Player.Opponent".equals(sa.getParam("Choices"))
                    && damage != null && damage.getApi() == ApiType.DealDamage && "ChosenPlayer".equals(damage.getParam("Defined"));
        });
    }
    private static boolean cloneShape(Card card) {
        return card.getReplacementEffects().stream().anyMatch(r -> {
            var sa = r.getOverridingAbility();
            return !r.isSuppressed() && sa != null && sa.getApi() == ApiType.Clone
                    && "Creature.YouCtrl+Other".equals(sa.getParam("Choices")) && sa.hasParam("AddStaticAbilities");
        });
    }
    private static boolean tripleDamage(Card card) {
        return card.getReplacementEffects().stream().anyMatch(r -> {
            var sa = r.getOverridingAbility();
            return !r.isSuppressed() && r.getMode() == forge.game.replacement.ReplacementType.DamageDone
                    && "Card.YouCtrl,Emblem.YouCtrl".equals(r.getParam("ValidSource")) && sa != null
                    && "ReplaceCount$DamageAmount/Thrice".equals(card.getSVar(sa.getParamOrDefault("VarValue", "")));
        });
    }
    private String name(int i) { return plan.pieces().get(i).name(); }
}
