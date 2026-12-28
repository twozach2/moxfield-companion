package companion.forgepilot;

import forge.card.ICardFace;
import forge.game.spellability.SpellAbility;
import forge.game.trigger.WrappedAbility;

import java.util.function.Predicate;

/** Per-game execution logic. Return only a checked action, or null to defer. */
interface ComboLine extends ComboSetup.Goal {
    ComboPlan plan();

    @Override default String setupId() { return plan().id(); }

    @Override default String tutorTarget(ComboPilot pilot, ComboSetup.Position position) {
        String missing = plan().missingPiece(position.hand().keySet(), position.board().keySet());
        return missing != null && mayAssemble(pilot) ? missing : null;
    }

    /** Optional public-state guard for assembling a line that is no longer useful. */
    default boolean mayAssemble(ComboPilot pilot) {
        return true;
    }

    SpellAbility chooseAction(ComboPilot pilot);

    /** Stock-first lines may act only on a quoted finish or resume work they already offered. */
    default SpellAbility chooseStockFirst(ComboPilot pilot, ComboSetup.Position position, boolean idle) { return null; }

    default ComboPilot.Kind actionKind(SpellAbility ability) {
        return ComboPilot.Kind.OFFER_ACTION;
    }

    default String chooseCardName(ComboPilot pilot, SpellAbility spell, Predicate<ICardFace> allowed) {
        return null;
    }

    /** Null leaves the native optional effect to stock Forge. */
    default Boolean confirmTrigger(ComboPilot pilot, WrappedAbility ability) { return null; }

    default Boolean confirmAction(ComboPilot pilot, SpellAbility ability) { return null; }

    /** Claim only a target choice this line owns; false means no legal choice. */
    default Boolean chooseTargets(ComboPilot pilot, SpellAbility ability) { return null; }
}
