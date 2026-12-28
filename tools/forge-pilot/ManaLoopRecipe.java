package companion.forgepilot;

import java.io.BufferedReader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.LinkedHashSet;
import java.util.Set;

/** Data-only hint, not an assertion that the line is legal or profitable. */
record ManaLoopRecipe(String id, String producer, String untapper, String payoff, Set<String> supports) {
    static final int MAX_RECIPES = 16;

    static List<ManaLoopRecipe> load(Path file) throws java.io.IOException {
        return loadFile(file).mana();
    }

    record FileRecipes(List<ManaLoopRecipe> mana, List<TopRecastLine.Recipe> top, List<PersistMillLine.Recipe> persist,
                       List<SacDrainLine.Recipe> sacDrain, List<NativePayoffLine.Recipe> nativePayoffs,
                       boolean stockFirst) {}

    static FileRecipes loadFile(Path file) throws java.io.IOException {
        var recipes = new ArrayList<ManaLoopRecipe>();
        var topRecipes = new ArrayList<TopRecastLine.Recipe>();
        var persistRecipes = new ArrayList<PersistMillLine.Recipe>();
        var sacDrainRecipes = new ArrayList<SacDrainLine.Recipe>();
        var nativePayoffs = new ArrayList<NativePayoffLine.Recipe>();
        var ids = new HashSet<String>();
        boolean stockFirst = false;
        try (BufferedReader reader = Files.newBufferedReader(file)) {
            String line;
            int lineNumber = 0;
            while ((line = reader.readLine()) != null) {
                lineNumber++;
                if (line.isBlank() || line.startsWith("#")) continue;
                var fields = line.split("\t", -1);
                if (fields[0].equals("@strategy")) {
                    if (stockFirst || fields.length != 2 || !fields[1].equals("stock-first")) {
                        throw new IllegalArgumentException("Invalid strategy at line " + lineNumber);
                    }
                    stockFirst = true;
                    continue;
                }
                if (ids.size() == MAX_RECIPES) throw new IllegalArgumentException("Too many pilot recipes");
                var nativeMode = NativePayoffLine.Mode.byTag(fields[0]);
                if (nativeMode != null) {
                    int arity = switch (nativeMode) {
                        case FLICKER_MANA, GRAVE_DRAIN, TAP_TREASURE, RIPPLE_COMBAT, CLONE_DAMAGE,
                                ETB_PERSIST, ETB_BLINK, ESCAPE_STORM, EVOLVE_DRAIN -> 5;
                        default -> 4;
                    };
                    if (fields.length != arity || !validId(fields[1], ids)
                            || java.util.Arrays.stream(fields).skip(2).anyMatch(value -> !cardName(value))
                            || java.util.Arrays.stream(fields).skip(2).distinct().count() != arity - 2) {
                        throw new IllegalArgumentException("Invalid " + fields[0] + " recipe at line " + lineNumber);
                    }
                    var plan = new ComboPlan(fields[1], java.util.Arrays.stream(fields).skip(2)
                            .map(name -> new ComboPlan.Piece(name, true)).toList());
                    nativePayoffs.add(new NativePayoffLine.Recipe(nativeMode, plan));
                    continue;
                }
                var tag = fields[0];
                if (Set.of("@recast", "@recast-damage", "@life-recast", "@persist-mill", "@persist-mill-tutors",
                        "@persist-damage", "@sac-drain").contains(tag)) {
                    int arity = tag.equals("@recast-damage") ? 6 : 5;
                    if (fields.length != arity || !validId(fields[1], ids)
                            || java.util.Arrays.stream(fields).skip(2).anyMatch(value -> !cardName(value))
                            || java.util.Arrays.stream(fields).skip(2).distinct().count() != arity - 2) {
                        throw new IllegalArgumentException("Invalid " + tag + " recipe at line " + lineNumber);
                    }
                    var plan = new ComboPlan(fields[1], java.util.Arrays.stream(fields).skip(2)
                            .map(name -> new ComboPlan.Piece(name, true)).toList());
                    if (tag.equals("@recast") || tag.equals("@recast-damage") || tag.equals("@life-recast")) {
                        topRecipes.add(new TopRecastLine.Recipe(plan, tag.equals("@life-recast")));
                    } else if (fields[0].equals("@sac-drain")) {
                        sacDrainRecipes.add(new SacDrainLine.Recipe(plan));
                    } else {
                        persistRecipes.add(new PersistMillLine.Recipe(plan, fields[0].equals("@persist-mill-tutors"),
                                fields[0].equals("@persist-damage")));
                    }
                    continue;
                }
                if (fields.length < 4 || fields.length > 5 || !validId(fields[0], ids)
                        || !cardName(fields[1]) || !cardName(fields[2]) || !cardName(fields[3])
                        || fields[3].equals(fields[1]) || fields[3].equals(fields[2])) {
                    throw new IllegalArgumentException("Invalid mana recipe at line " + lineNumber);
                }
                var supports = new HashSet<String>();
                if (fields.length == 5) {
                    for (String support : fields[4].split(";", -1)) {
                        if (!cardName(support) || support.equals(fields[1]) || support.equals(fields[2])
                                || support.equals(fields[3]) || !supports.add(support) || supports.size() > 4) {
                            throw new IllegalArgumentException("Invalid mana recipe support at line " + lineNumber);
                        }
                    }
                }
                recipes.add(new ManaLoopRecipe(fields[0], fields[1], fields[2], fields[3], Set.copyOf(supports)));
            }
        }
        if (ids.isEmpty()) throw new IllegalArgumentException("Pilot recipe file is empty");
        return new FileRecipes(List.copyOf(recipes), List.copyOf(topRecipes), List.copyOf(persistRecipes),
                List.copyOf(sacDrainRecipes), List.copyOf(nativePayoffs), stockFirst);
    }

    private static boolean validId(String raw, Set<String> ids) {
        return raw.matches("[A-Za-z0-9][A-Za-z0-9:._-]{0,95}") && ids.add(raw);
    }

    boolean matches(Set<String> names) {
        return names.contains(producer) && names.contains(untapper) && names.contains(payoff)
                && names.containsAll(supports);
    }

    boolean matchesDeck(Set<String> mainboard, Set<String> commanders) {
        return mainboard.contains(producer) && mainboard.contains(untapper) && mainboard.contains(payoff)
                && supports.stream().allMatch(name -> mainboard.contains(name) || commanders.contains(name));
    }

    boolean usesEnginePiece(String name) {
        return producer.equals(name) || untapper.equals(name) || supports.contains(name);
    }

    boolean hasEngine(Set<String> battlefield) {
        return battlefield.contains(producer) && battlefield.contains(untapper) && battlefield.containsAll(supports);
    }

    List<String> deploymentOrder() {
        var order = new LinkedHashSet<String>();
        order.add(producer);
        order.add(untapper);
        supports.stream().sorted().forEach(order::add);
        order.add(payoff);
        return List.copyOf(order);
    }

    private static boolean cardName(String value) {
        return !value.isBlank() && value.length() <= 160 && value.equals(value.strip())
                && value.chars().noneMatch(Character::isISOControl);
    }
}
