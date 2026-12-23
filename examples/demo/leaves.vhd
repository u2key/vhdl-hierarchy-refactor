library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity synchronizer is
  generic (
    W : integer := 8
  );
  port (
    clk : in  std_logic;
    d   : in  std_logic_vector(W-1 downto 0);
    q   : out std_logic_vector(W-1 downto 0)
  );
end entity synchronizer;

architecture rtl of synchronizer is
  signal s1, s2 : std_logic_vector(W-1 downto 0);
begin
  process (clk)
  begin
    if rising_edge(clk) then
      s1 <= d;
      s2 <= s1;
    end if;
  end process;
  q <= s2;
end architecture rtl;

library ieee;
use ieee.std_logic_1164.all;

entity filter is
  generic (
    W : integer := 8
  );
  port (
    clk  : in  std_logic;
    din  : in  std_logic_vector(W-1 downto 0);
    dout : out std_logic_vector(W-1 downto 0)
  );
end entity filter;

architecture rtl of filter is
  signal prev : std_logic_vector(W-1 downto 0);
begin
  process (clk)
  begin
    if rising_edge(clk) then
      prev <= din;
      dout <= din and prev;
    end if;
  end process;
end architecture rtl;

library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity counter is
  port (
    clk   : in  std_logic;
    rst   : in  std_logic;
    count : out unsigned(3 downto 0)
  );
end entity counter;

architecture rtl of counter is
  signal c : unsigned(3 downto 0);
begin
  process (clk)
  begin
    if rising_edge(clk) then
      if rst = '1' then
        c <= (others => '0');
      else
        c <= c + 1;
      end if;
    end if;
  end process;
  count <= c;
end architecture rtl;

library ieee;
use ieee.std_logic_1164.all;

entity led_driver is
  port (
    clk  : in  std_logic;
    tick : in  std_logic;
    led  : out std_logic
  );
end entity led_driver;

architecture rtl of led_driver is
  signal state : std_logic := '0';
begin
  process (clk)
  begin
    if rising_edge(clk) then
      if tick = '1' then
        state <= not state;
      end if;
    end if;
  end process;
  led <= state;
end architecture rtl;
