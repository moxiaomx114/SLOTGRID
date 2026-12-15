const { withMainActivity } = require('@expo/config-plugins');

const IMPORTS = [
  'import androidx.core.view.WindowCompat',
  'import androidx.core.view.WindowInsetsCompat',
  'import androidx.core.view.WindowInsetsControllerCompat',
];

const IMMERSIVE_METHODS = `
  override fun onResume() {
    super.onResume()
    hideSystemNavigationBar()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) {
      hideSystemNavigationBar()
    }
  }

  private fun hideSystemNavigationBar() {
    runCatching {
      window.decorView.post {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior =
          WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.navigationBars())
      }
    }
  }
`;

module.exports = function withImmersiveNavBar(config) {
  return withMainActivity(config, (mod) => {
    let contents = mod.modResults.contents;

    for (const imp of IMPORTS) {
      if (!contents.includes(imp)) {
        contents = contents.replace(
          'import android.os.Bundle',
          `import android.os.Bundle\n${imp}`,
        );
      }
    }

    if (!contents.includes('hideSystemNavigationBar()')) {
      contents = contents.replace(
        'super.onCreate(null)',
        'super.onCreate(null)\n    hideSystemNavigationBar()',
      );
      const lastBrace = contents.lastIndexOf('}');
      if (lastBrace !== -1) {
        contents = `${contents.slice(0, lastBrace)}${IMMERSIVE_METHODS}}\n`;
      }
    }

    mod.modResults.contents = contents;
    return mod;
  });
};
