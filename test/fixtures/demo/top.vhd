library ieee;
use ieee.std_logic_1164.all;

entity top is
  generic (
    G_WIDTH : integer := 8
  );
  port (
    clk  : in  std_logic;
    rst  : in  std_logic;
    din  : in  std_logic_vector(G_WIDTH-1 downto 0);
    dout : out std_logic_vector(G_WIDTH-1 downto 0);
    led  : out std_logic
  );
end entity top;

architecture rtl of top is
  signal din_sync : std_logic_vector(G_WIDTH-1 downto 0);
  signal tick     : std_logic;
  signal blink    : std_logic;

  component led_driver is
    port (
      clk  : in  std_logic;
      tick : in  std_logic;
      led  : out std_logic
    );
  end component;
begin
  u_io : entity work.io_block
    generic map (
      W => G_WIDTH
    )
    port map (
      clk  => clk,
      din  => din,
      dout => din_sync
    );

  u_core : entity work.core
    generic map (
      W => G_WIDTH
    )
    port map (
      clk  => clk,
      rst  => rst,
      din  => din_sync,
      dout => dout,
      tick => tick
    );

  -- LED blinker
  u_led : led_driver
    port map (
      clk  => clk,
      tick => tick,
      led  => blink
    );

  led <= blink;
end architecture rtl;
