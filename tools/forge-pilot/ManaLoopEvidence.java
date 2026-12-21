package companion.forgepilot;

import com.google.common.eventbus.Subscribe;
import forge.game.Game;
import forge.game.card.Card;
import forge.game.event.GameEventCardChangeZone;
import forge.game.event.GameEventPlayerDamaged;
import forge.game.event.GameEventSpellResolved;
import forge.game.player.Player;
import forge.game.spellability.SpellAbility;
import forge.game.zone.ZoneType;

import java.util.function.Consumer;

/** Observe the offered ability's own resolution, not later outcomes or a similar stock action. */
final class ManaLoopEvidence {
    private record Pending(int id, String recipeId, ComboPilot.Kind kind, String card,
                           Card attachTo, Player target) {}

    private final Player player;
    private final Game game;
    private final Consumer<ComboPilot.Decision> trace;
    private Pending pending;
    private boolean sawPayoffEffect;

    ManaLoopEvidence(Player player, Game game, Consumer<ComboPilot.Decision> trace) {
        this.player = player;
        this.game = game;
        this.trace = trace;
        game.subscribeToEvents(this);
    }

    void watchDeployment(ManaLoopRecipe recipe, SpellAbility spell, Card attachTo) {
        pending = new Pending(spell.getId(), recipe.id(), ComboPilot.Kind.LOOP_DEPLOY_RESOLVED,
                spell.getHostCard().getName(), attachTo, null);
    }

    void watchPayoff(ManaLoopRecipe recipe, SpellAbility ability, Player target) {
        sawPayoffEffect = false;
        pending = new Pending(ability.getId(), recipe.id(), ComboPilot.Kind.LOOP_PAYOFF_RESOLVED,
                ability.getHostCard().getName(), null, target);
    }

    @Subscribe
    public void onCardChangeZone(GameEventCardChangeZone event) {
        if (pending == null || pending.kind != ComboPilot.Kind.LOOP_PAYOFF_RESOLVED || pending.target != null
                || event.from() == null || event.to() == null || event.to().player() == null
                || event.from().zoneType() != ZoneType.Library || event.to().zoneType() != ZoneType.Hand
                || event.to().player().getId() != player.getId()) return;
        if (resolvingPending() != null) sawPayoffEffect = true;
    }

    @Subscribe
    public void onPlayerDamaged(GameEventPlayerDamaged event) {
        if (pending == null || pending.target == null || event.amount() <= 0 || event.combat()
                || event.target().getId() != pending.target.getId()) return;
        var resolving = resolvingPending();
        if (resolving != null && event.source().getId() == resolving.getHostCard().getId()) sawPayoffEffect = true;
    }

    @Subscribe
    public void onSpellResolved(GameEventSpellResolved event) {
        SpellAbility resolving = resolvingPending();
        if (resolving == null || resolving.getId() != event.spell().getId()) return;
        Pending observed = pending;
        pending = null;
        if (event.hasFizzled()) return;
        boolean effect = switch (observed.kind) {
            case LOOP_DEPLOY_RESOLVED -> {
                var card = ManaLoopPilot.battlefield(player).get(observed.card);
                yield card != null && card.getId() == resolving.getHostCard().getId()
                        && (observed.attachTo == null || card.getEnchantingCard() == observed.attachTo);
            }
            case LOOP_PAYOFF_RESOLVED -> sawPayoffEffect && (observed.target == null || observed.target.getLife() <= 0);
            default -> false;
        };
        if (effect) {
            trace.accept(new ComboPilot.Decision(observed.recipeId, observed.kind, observed.card));
        }
    }

    private SpellAbility resolvingPending() {
        if (pending == null) return null;
        var ability = game.getStack().getResolvingAbility();
        return ability != null && ability.getActivatingPlayer() == player && matches(ability, pending.id) ? ability : null;
    }

    static boolean matches(SpellAbility ability, int offeredId) {
        var original = ability.getOriginalAbility();
        return offeredId >= 0 && (ability.getId() == offeredId || (original != null && original.getId() == offeredId));
    }
}
